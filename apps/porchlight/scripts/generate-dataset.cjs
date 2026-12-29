#!/usr/bin/env node
'use strict';
// Builds the synthetic evaluation dataset under datasets/evaluation/: ten households, one seed each (one household per
// App instance), each with a continuous history from 2025-01-01 through 2026-12-31.
//
// How. Each household in scripts/dataset-households.cjs is a hand-written outline: the family members the agency invited
// and the access each one has, the client and their profile, the agency with its services, office staff and policy, the
// caregivers, the payer's authorization periods, the weekly visit patterns (with the service of each visit), the
// family's marks and the client's medications. A seeded generator (mulberry32, SEED below) turns the outline into a
// dated timeline, and the timeline is replayed in chronological order through the App's own handlers
// (plugin.handleTool / plugin.applyEvent, checked against tools.json and schemas/events.schema.json as Core would, and
// validateSeed after every step), as scripts/generate-fixtures.cjs does for the smoke seeds. Every change request,
// extra-visit request, care plan request, offer, time record with its care log and care note, dispute, document, message,
// authorization period and notice is therefore one the App itself produces. Family members other than the account
// owner act by signing in (account.member_id), with the access the agency gave them.
//
// Two things are written into the seed directly rather than replayed. The agency publishes each week's visits about ten
// days ahead; those visits are written with a "created" history entry at the publication time, as the smoke fixtures hold
// the visits the agency had published (an event would record a "New visit" notice for each of several thousand visits).
// Family members the agency invites later in the window are added to the family list at their invitation time, as the
// App has no tool or event for invitations. Extra visits the agency adds later do go through porchlight.agency.visit_changed.
//
// Documents are PDF files the generator writes (care plans, assessments, the service agreement, medication lists,
// receipts computed with the App's weekly totals, letters, visit summaries); photos attached to care notes are the CC0
// photographs listed in datasets/photos/index.json, each used once in the whole dataset. Both reach the App with their
// event as bytes, and the App stores them as assets of their document or care note (ctx.assets.add, as Core does);
// each seed's files are written to datasets/evaluation/<household>/assets/ and described in its catalog.json.
//
// Actions that would fall after the seed clock (Monday 2026-12-28 08:00 in Chicago) are dropped, so each seed is the
// household as it stands then: scheduled visits in the last days, a pending offer, a change request, an extra-visit
// request and a care plan request still in review and, for representative accounts, an open dispute.
//
// Everything is invented: people, the agencies, the payers and all texts. All addresses use .example domains.
//
// The okafor seed is also the package's default seed (app.json fixtures.seed and fixtures.binding point at it), so this
// script writes its dataset descriptor and asset catalog to contribution/, its files to the package's assets/ and its
// clock to fixtures/clock.json, where the runtime and the contribution declaration look for them. The copies are
// byte-identical to the seed's own files.
//
//   node scripts/generate-dataset.cjs           rewrite datasets/evaluation/<household>/ (with its assets/), manifest.json and the package default
//   node scripts/generate-dataset.cjs --check   regenerate in memory and compare byte for byte with the files
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const plugin = require('../plugin.cjs');
const tools = require('../tools.json');
const time = require('../src/time.cjs');
const rules = require('../src/rules.cjs');
const views = require('../src/views.cjs');
const checks = require('../src/checks.cjs');
const {compile} = require('../tests/schema-validator.cjs');
const lib = require('./dataset-lib.cjs');
const {SERVICES, CAREGIVERS, about, FULL, HOUSEHOLDS} = require('./dataset-households.cjs');
const T = require('./dataset-texts.cjs');
const {pdf} = require('./simple-pdf.cjs');

const SEED = 20250101;
const TOOL_VERSION = '2.0.0';
const DATASET_VERSION = '2.0.0';
const CLOCK = '2026-12-28T08:00:00-06:00';
const CLOCK_MS = Date.parse(CLOCK);
// The package's default seed (app.json): its descriptor, catalog and clock are also written to contribution/ and fixtures/.
const DEFAULT_SLUG = 'okafor';
const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
// Core's MCP server refuses a request line above 2 MiB. A seed's env.load_seed request carries its files in base64, so
// the generator keeps every request below 2000 KiB, about 2 percent under that limit.
const MAX_LOAD_BYTES = 2000 * 1024;

const ROOT = lib.ROOT;
const seedValid = compile(require('../schemas/seed.schema.json'), path.join(ROOT, 'schemas'));
const eventValid = compile(require('../schemas/events.schema.json'), path.join(ROOT, 'schemas'));
const TOOLS = new Map(tools.map(t => [t.name, {...t, valid: compile(t.inputSchema, ROOT)}]));
// Photos for care notes: [{file, title, note, ...provenance}], `note` written for the photo with {first}, {he}, {his},
// {him}, {self}, {He}, {His} for the client. Photo i goes to household i mod 10.
const PHOTO_DIR = path.join(ROOT, 'datasets/photos'), PHOTO_INDEX = path.join(PHOTO_DIR, 'index.json');
const PHOTOS = fs.existsSync(PHOTO_INDEX) ? JSON.parse(fs.readFileSync(PHOTO_INDEX, 'utf8')).photos : [];
// Each household's photos. The first household (okafor, the package's default seed) has every tenth photo of the index,
// the set the ShiftCare reference account was filled to match; the others share the rest in index order, each as many
// as its outline's `photos` says, so the households have different numbers of photos.
const PHOTO_SETS = (() => {
  if (!PHOTOS.length) return HOUSEHOLDS.map(() => []);
  const first = PHOTOS.filter((_, i) => i % HOUSEHOLDS.length === 0), rest = PHOTOS.filter((_, i) => i % HOUSEHOLDS.length !== 0);
  let k = 0;
  const sets = HOUSEHOLDS.map((h, j) => j === 0 ? first : rest.slice(k, k += h.photos));
  if (k !== rest.length) throw new Error('the outlines give ' + k + ' photos to the other households; the index has ' + rest.length);
  return sets;
})();
// The share of office notes a nurse follows up with a visit summary document.
const SUMMARY_RATE = 0.08;
// A number in [0, 1) from a text (FNV-1a with a final mix), for choices that must not draw from a household's random
// stream: the wording of notes and messages and the documents added after dataset 2.0.0. Drawing from the stream there
// would change every later draw of the household, and with it its visits and requests.
function hashUnit(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0; h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// ---- Deterministic random numbers ------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOLIDAYS = {
  '2025-01-01': 'New Year\'s Day', '2025-05-26': 'Memorial Day', '2025-07-04': 'Independence Day', '2025-09-01': 'Labor Day', '2025-11-27': 'Thanksgiving',
  '2025-12-25': 'Christmas Day', '2026-01-01': 'New Year\'s Day', '2026-05-25': 'Memorial Day', '2026-07-03': 'Independence Day (observed)', '2026-09-07': 'Labor Day',
  '2026-11-26': 'Thanksgiving', '2026-12-25': 'Christmas Day'
};
const RETIME_NOTE = 'Caregiver route change.';
// The numbers of the clients and agencies in the household outlines; a family member gets none of them.
const NUMBERS_IN_USE = new Set(HOUSEHOLDS.flatMap(h => [h.client.phone, h.agency.phone]));
const personId = name => 'person-' + name.normalize('NFD').replace(/[^A-Za-z\s-]/g, '').trim().toLowerCase().replace(/\s+/g, '-');
const displayName = name => { const parts = name.split(' '); return parts.length > 1 ? parts[0] + ' ' + parts.at(-1)[0] : name; };
const money = cents => '$' + (cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longDate = day => MONTHS[Number(day.slice(5, 7)) - 1] + ' ' + Number(day.slice(8, 10)) + ', ' + day.slice(0, 4);

// ---- One household ------------------------------------------------------------------------------------------------
function build(account, index) {
  const rand = mulberry32(SEED + 7919 * (index + 1));
  const uniform = (lo, hi) => lo + rand() * (hi - lo);
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const pick = list => list[Math.floor(rand() * list.length)];
  const chance = p => rand() < p;
  const policy = account.agency, zone = policy.time_zone, rep = account.role === 'representative';
  // The texts of a family member, who may call the client something else than the owner does (the outline's `voices`).
  const voiceOf = memberId => ({...account.voice, ...((account.voices || {})[memberId] || {})});
  const textOf = memberId => T.familyTexts(voiceOf(memberId));
  const first = account.client.name.split(' ')[0], F = T.forms(account.voice, first), formsOf = memberId => T.forms(voiceOf(memberId), first);
  const at = (date, hhmm) => time.atLocal(zone, date, hhmm);
  const localDayOf = t => time.localDate(zone, t);
  const iso = ms => time.format(zone, ms);
  // "9:00 AM" and "Thursday" in the agency's zone, for the texts.
  const clock12 = t => { const [h, m] = time.localTime(zone, t).slice(11, 16).split(':').map(Number); return (h % 12 || 12) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM'); };
  const dayName = t => time.dayName(time.localDate(zone, t));
  const ms = value => typeof value === 'number' ? value : Date.parse(value);
  const quarterDown = t => Math.floor(t / (15 * MINUTE)) * 15 * MINUTE;
  // The household joins the portal when its first authorization is issued (okafor at the window start, the others in the
  // first half of 2025); nothing happens before that.
  const START = Math.max(at(lib.WINDOW.from, '00:00'), at(account.authorizations[0][0], account.authorizations[0][1]));
  const openDay = localDayOf(START);
  const localDay = t => time.localDate(zone, t);
  const shortDay = day => time.dayName(day) + ', ' + MONTHS[Number(day.slice(5, 7)) - 1].slice(0, 3) + ' ' + Number(day.slice(8, 10));
  // A local time on a date, at a whole minute in [from, to] (minutes of the day).
  const daytime = (date, from, to) => at(date, '00:00') + int(from, to) * MINUTE;
  // The next office time at or after t: weekdays 08:30-16:30.
  function office(t) {
    for (let k = 0; k < 10; k++) {
      const day = localDay(t), weekday = new Date(day + 'T12:00:00Z').getUTCDay() || 7;   // ISO: Monday 1 .. Sunday 7
      const open = at(day, '08:30'), close = at(day, '16:30');
      if (weekday <= 5 && t <= close) return Math.max(t, open + int(0, 45) * MINUTE);
      t = at(time.addDays(day, 1), '00:00');
    }
    throw new Error('no office time');
  }
  // A working day after t, 09:30 to 11:30, the minute taken from the key: for documents that must not draw from the
  // household's random stream (see hashUnit).
  function deskTime(t, key) {
    let day = localDay(t + DAY);
    while ((new Date(day + 'T12:00:00Z').getUTCDay() || 7) > 5) day = time.addDays(day, 1);
    return at(day, '09:30') + Math.floor(120 * hashUnit(key)) * MINUTE;
  }
  // A document's time: on day, from `from` plus up to `minutes`, the minute taken from the household and the document
  // (no draw from the random stream), so that the same document reaches two households at different times.
  const docAt = (day, from, minutes, key) => at(day, from) + Math.floor(minutes * hashUnit(account.slug + '/doc-time/' + key)) * MINUTE;
  const stats = {refused: {}, skipped_slots: 0};
  // Outcomes are dealt from shuffled decks rather than drawn one by one, so that every outcome occurs in every household
  // in about the stated proportion. A card is a number that falls in the interval of its outcome below.
  const deck = cards => { const list = cards.flatMap(([value, n]) => Array(n).fill(value)); let i = list.length; return () => {
    if (i === list.length) { for (let k = list.length - 1; k > 0; k--) { const j = Math.floor(rand() * (k + 1)); [list[k], list[j]] = [list[j], list[k]]; } i = 0; }
    return list[i++];
  }; };
  const disputeFate = deck([[0.1, 5], [0.6, 3], [0.9, 2]]);                       // upheld, rejected, withdrawn
  const changeFate = deck([[0.1, 11], [0.6, 4], [0.8, 2], [0.9, 2], [0.99, 1]]);   // approved, declined, withdrawn, superseded, lapses
  const addFate = deck([[0.1, 3], [0.6, 2], [0.8, 1]]);                            // approved, declined, withdrawn
  const planFate = deck([[0.1, 6], [0.6, 3], [0.8, 1]]);                           // approved, declined, withdrawn
  const offerFate = deck([[0.1, 7], [0.7, 3], [0.8, 2], [0.95, 2]]);              // accepted, declined, expires, withdrawn by a reassignment
  const refuse = (what, code) => { const key = what + ':' + code; stats.refused[key] = (stats.refused[key] || 0) + 1; };
  const serviceOf = key => SERVICES[key || account.service];

  // The seed before its history: the owner's membership, client, agency, roster, the first authorization period.
  const [firstAuth] = account.authorizations;
  const opened = iso(at(firstAuth[0], firstAuth[1]));
  const owner = {id: 'fm-1', person_id: account.owner.person_id, name: account.owner.name, relationship: account.relationship, email: account.owner.email, role: account.role,
    access: {...(account.owner.access || FULL)}, invited_at: opened};
  const invited = account.family.map(([name, relationship, role, access, day, email], i) => ({id: 'fm-' + (i + 2), person_id: personId(name), name, relationship, email, role,
    access: {...access}, invited_at: iso(daytime(day, 9 * 60, 16 * 60))}));
  // Contact numbers of the family members, in the fictional 555-01xx range, a different one for each. A member without one
  // has not entered it (about one in four of the invited).
  const ownNumber = n => { const phone = '+1-555-01' + String(n % 100).padStart(2, '0'); return NUMBERS_IN_USE.has(phone) ? ownNumber(n + 1) : phone; };
  for (const [k, m] of [owner, ...invited].entries()) if (k === 0 || hashUnit(account.slug + '/phone/' + m.id) < 0.75) m.phone = ownNumber(3 + index * 9 + k * 2);
  let data = {
    account_id: account.account_id, owner_person_id: account.owner.person_id, account: {member_id: 'fm-1', muted_notice_types: [], deleted_notice_ids: []}, family: [owner],
    client: account.client, agency: policy,
    authorization: {payer: account.payer, reference: account.reference, periods: [{id: 'au-1', weekly_minutes: firstAuth[3] * 60, from: firstAuth[2], until: firstAuth[4], created_at: opened}]},
    caregivers: account.roster.map(id => { const [name, person_id, languages, skills] = CAREGIVERS[id]; return {id, name, person_id, languages, skills, about: about(id), mark: 'none', note: '', marked_at: null}; }),
    series: [], visits: [], changes: [], plan_changes: [], offers: [], records: [], notes: [], documents: [], messages: [], message_reads: [], disputes: [], notices: [],
    counters: {visit: 0, change: 0, plan_change: 0, offer: 0, record: 0, note: 0, document: 0, message: 0, dispute: 0, authorization: 1}
  };
  const binding = {
    people: [{person_id: owner.person_id, name: owner.name}, ...invited.map(m => ({person_id: m.person_id, name: m.name})), {person_id: account.client.person_id, name: account.client.name},
      ...account.roster.map(id => ({person_id: CAREGIVERS[id][1], name: CAREGIVERS[id][0]}))],
    accounts: [{app_id: 'porchlight', account_id: account.account_id, owner_person_id: account.owner.person_id}],
    objects: {porchlight: []}
  };
  // Files the App stores through ctx.assets.add, as Core's asset writer would: asset ID -> {object_type, object_id,
  // filename, mime_type, bytes}. An event's or a message's files are kept only if the App accepts it.
  const assets = new Map();
  let staged = [];
  const assetWriter = {add({object_type, object_id, files}) {
    return files.map((file, k) => {
      const bytes = Buffer.from(file.base64, 'base64');
      assert.equal(lib.sha(bytes), file.sha256, account.slug + ': hash of ' + file.filename);
      if (file.mime_type === 'image/jpeg') assert.ok(Number.isInteger(file.media?.image?.width) && Number.isInteger(file.media?.image?.height), account.slug + ': a photo without its size, which Core refuses: ' + file.filename);
      assert.ok(![...assets.values(), ...staged.map(s => s[1])].some(a => a.filename === file.filename), account.slug + ': file name used twice: ' + file.filename);
      const id = object_id + '-' + (file.mime_type === 'application/pdf' ? 'pdf' : 'photo') + (k ? '-' + (k + 1) : '');
      staged.push([id, {object_type, object_id, filename: file.filename, mime_type: file.mime_type, bytes}]);
      return id;
    });
  }};
  const upload = (filename, mimeType, bytes) => ({filename, mime_type: mimeType, base64: bytes.toString('base64'), sha256: lib.sha(bytes)});
  const ctx = {app_id: 'porchlight', run_id: 'generate-dataset', role: 'agent', virtual_now: opened, binding};
  plugin.validateSeed(ctx, data);

  // ---- Calls through the App, as Core would make them --------------------------------------------------------
  let revision = 0, events = 0;
  function call(name, args) {
    const tool = TOOLS.get(name);
    const full = tool.read_only ? args : {...args, expected_version: {epoch: 1, revision}, request_id: 'generate-' + account.slug + '-' + (revision + 1)};
    assert.ok(tool.valid(full), 'generator built arguments that Core would reject: ' + name + ' ' + JSON.stringify(args));
    staged = [];
    try {
      const out = plugin.handleTool(Object.freeze({...ctx, assets: assetWriter}), structuredClone(data), name, full);
      plugin.validateSeed(ctx, out.data);
      if (!tool.read_only) { data = out.data; revision++; }
      for (const [id, asset] of staged) assets.set(id, asset);
      return {ok: true, result: out.result};
    } catch (error) {
      if (!error.code || error.code === 'invalid_seed') throw error;
      refuse(name, error.code);
      return {ok: false, code: error.code, message: error.message};
    }
  }
  function apply(operation, payload) {
    const event = {event_id: 'gen-' + account.slug + '-' + (++events), at: ctx.virtual_now, operation, payload};
    assert.ok(eventValid(event), 'generator built an event that Core would reject: ' + JSON.stringify(event));
    staged = [];
    try {
      const out = plugin.applyEvent(Object.freeze({...ctx, role: 'infra', assets: assetWriter}), structuredClone(data), event);
      plugin.validateSeed(ctx, out);
      data = out;
      revision++;
      for (const [id, asset] of staged) assets.set(id, asset);
      return {ok: true};
    } catch (error) {
      if (!error.code || error.code === 'invalid_seed') throw error;
      refuse(operation, error.code);
      return {ok: false, code: error.code, message: error.message};
    }
  }
  // Family members: who may do what. The owner acts most often; others act with the access the agency gave them.
  const signedIn = () => data.family.find(m => m.id === data.account.member_id);
  function actor(flag, {representative = false} = {}) {
    const eligible = data.family.filter(m => (!flag || m.access[flag]) && (!representative || m.role === 'representative'));
    if (!eligible.length) return null;
    const others = eligible.filter(m => m.id !== 'fm-1');
    return eligible.some(m => m.id === 'fm-1') && (!others.length || chance(0.6)) ? 'fm-1' : pick(others).id;
  }
  function as(memberId, run) {
    data.account.member_id = memberId;
    try { return run(); } finally { data.account.member_id = 'fm-1'; }
  }
  const visit = id => data.visits.find(v => v.id === id);
  const now = () => ms(ctx.virtual_now);
  const statusOf = (kind, record) => rules.statusOf(data, kind, record, ctx.virtual_now);
  const marked = mark => data.caregivers.filter(c => c.mark === mark).map(c => c.id);
  const caregiverName = id => data.caregivers.find(c => c.id === id).name;
  const taken = () => new Set([...data.visits.map(v => v.id)]);
  function newVisitId() {
    const used = taken();
    let n = data.counters.visit;
    do n++; while (used.has('v-' + n));
    data.counters.visit = n;
    return 'v-' + n;
  }
  function freeVisitId() {
    const used = taken();
    let n = data.counters.visit;
    do n++; while (used.has('v-' + n));
    return 'v-' + n;
  }

  // ---- The timeline ------------------------------------------------------------------------------------------
  const plan = [];
  let order = 0;
  // An action planned before the household joined the portal is dropped: it was not a client of the portal yet.
  const schedule = (t, run) => { if (t <= CLOCK_MS && t >= START) plan.push({t, order: order++, run}); };
  // A follow-up by a person: moved into waking hours (07:00-21:30 local) and dropped when there is no longer time for it
  // (after `latest`) or it would not be after the current step.
  function waking(t) {
    const day = localDay(t), minute = (t - at(day, '00:00')) / MINUTE;
    if (minute < 7 * 60) return at(day, '07:00') + int(0, 90) * MINUTE;
    if (minute > 21 * 60 + 30) return at(time.addDays(day, 1), '07:00') + int(0, 90) * MINUTE;
    return t;
  }
  const later = (t, run, latest = Infinity) => { const when = waking(t); if (when > now() && when <= latest) schedule(when, run); };
  let horizon = null;   // the last date whose visits are published

  // Family members the agency invites during the window.
  for (const member of invited) schedule(ms(member.invited_at), () => { data.family.push(structuredClone(member)); plugin.validateSeed(ctx, data); });

  // Weekly patterns and holidays: the agency publishes each week about ten days ahead.
  const patternFor = monday => account.patterns.filter(([from]) => from <= monday).at(-1)[1];
  const mondayOf = t => time.weekOf(zone, t);
  for (let monday = '2024-12-30'; monday <= '2026-12-28'; monday = time.addDays(monday, 7)) {
    const published = Math.max(START, at(time.addDays(monday, -10), '10:00') + int(0, 90) * MINUTE);
    schedule(published, () => publishWeek(monday));
  }
  // The agency sets each line of the weekly pattern up as a repeating service, one calendar month at a time ("Repeats
  // every 1 weeks (Wed) until 31 Dec 2026, 5 occurrences"), so a service ends with its month or with the last week the
  // pattern has it. A slot skipped for an overlap is no occurrence. No draw, so the visits are as before.
  const slotKey = slot => slot.join('|');
  const openSeries = new Map();
  function seriesFor(slot, date, monday) {
    const month = date.slice(0, 7), key = month + '|' + slotKey(slot);
    if (!openSeries.has(key)) {
      const [y, m] = month.split('-').map(Number);
      let until = month + '-' + String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0');
      for (let next = time.addDays(monday, 7); time.addDays(next, slot[0] - 1) <= until; next = time.addDays(next, 7)) {
        if (!patternFor(next).some(other => slotKey(other) === slotKey(slot))) until = time.addDays(next, -1);
      }
      openSeries.set(key, {id: 'sr-' + (openSeries.size + 1), every_weeks: 1, weekday: slot[0], until, occurrences: 0});
      data.series.push(openSeries.get(key));
    }
    const {id} = openSeries.get(key);
    data.series.find(s => s.id === id).occurrences++;
    return id;
  }
  const shiftName = (from, service) => (from < '12:00' ? 'Morning ' : from < '17:00' ? 'Afternoon ' : 'Evening ') + service.name.toLowerCase();
  function publishWeek(monday) {
    for (const slot of patternFor(monday)) {
      const [weekday, from, to, caregiver, key] = slot;
      const date = time.addDays(monday, weekday - 1);
      if (date < lib.WINDOW.from || date > lib.WINDOW.to) continue;
      const start = at(date, from), end = at(date, to), service = serviceOf(key);
      if (start <= START) continue;
      if (checks.overlapping(data, iso(start), iso(end), null)) { stats.skipped_slots++; continue; }
      const id = newVisitId(), created = ctx.virtual_now;
      data.visits.push({id, start: iso(start), end: iso(end), caregiver_id: caregiver, status: 'scheduled', service: service.name, description: service.description, tasks: structuredClone(service.tasks),
        cancelled_by: null, cancel_reason: null, late: false, fee_minutes: 0, fee_cents: 0,
        created_at: created, updated_at: created, history: [{at: created, action: 'created', start: iso(start), end: iso(end), caregiver_id: caregiver, note: 'Published by the agency.'}],
        series_id: seriesFor(slot, date, monday), ...(account.shift_names ? {shift_name: shiftName(from, service)} : {})});
      scheduleRecord(id);
      if (HOLIDAYS[date]) {
        // The office is closed: the agency cancels the visit a few days after publishing it (or on the morning of New Year's Day 2025).
        const when = Math.min(now() + 3 * DAY, start - 3 * HOUR);
        schedule(when, () => {
          const v = visit(id);
          if (v.status === 'cancelled' || statusOf('visit', v) === 'completed') return;
          apply('porchlight.agency.visit_changed', {action: 'cancel', visit_id: id, reason: 'Office closed for ' + HOLIDAYS[date]});
        });
      }
    }
    plugin.validateSeed(ctx, data);
    horizon = time.addDays(monday, 6);
  }

  // ---- Visits recorded, with the care log and care notes ---------------------------------------------------------
  // Photos of this household, each planned for about one point of the window and attached to the first shared note after it.
  // Each photo is due at its even share of the window; a photo that fits some months only (tulips, autumn leaves) is
  // due in the nearest of those months instead.
  const lastPhoto = CLOCK_MS - 14 * DAY;
  const planned = PHOTO_SETS[index].map((photo, k, list) => {
    const even = START + (k + 0.5 + uniform(-0.3, 0.3)) * (lastPhoto - START) / list.length, day = String(int(5, 24)).padStart(2, '0');
    if (!photo.months) return {photo, due: even};
    const options = [2025, 2026].flatMap(year => photo.months.map(m => at(year + '-' + String(m).padStart(2, '0') + '-' + day, '12:00'))).filter(t => t > START && t < lastPhoto);
    return {photo, due: options.sort((x, y) => Math.abs(x - even) - Math.abs(y - even))[0]};
  }).sort((x, y) => x.due - y.due);
  const photos = planned.map(p => p.photo), photoDue = planned.map(p => p.due);
  let photoNext = 0;
  const fill = (template, facts) => template.replace(/\{(\w+)\}/g, (_, key) => { assert.ok(key in facts, 'photo note uses {' + key + '}'); return facts[key]; });
  function careNote(v, done) {
    const month = Number(localDay(ms(v.start)).slice(5, 7)), season = month >= 4 && month <= 10 ? 'warm' : 'cold';
    const status = new Map(done.map(t => [t.name, t.done]));
    const next = data.visits.filter(x => x.caregiver_id === v.caregiver_id && x.status === 'scheduled' && ms(x.start) > ms(v.end) && ms(x.start) < ms(v.end) + 8 * DAY)
      .sort((a, b) => ms(a.start) - ms(b.start))[0];
    const facts = {...F, bp: int(112, 148) + '/' + int(66, 88), nextDay: next ? dayName(ms(next.start)) : null};
    const usable = (T.ACTIVITY[v.service] || []).filter(([task, , when]) => (!when || when === season) &&
      (task === null || (task[0] === '!' ? status.get(task.slice(1)) === false : status.get(task) === true)));
    const parts = [T.say(pick(usable)[1], facts), T.say(pick(T.MOOD), facts)];
    const closing = pick(T.CLOSING), roll = rand();
    if (roll < 0.3 && (facts.nextDay || closing !== T.CLOSING[0])) parts.push(T.say(closing, facts));
    return parts.join(' ');
  }
  // Each visit is recorded by the agency about an hour after it ends (check-in and check-out from the caregiver's phone).
  function scheduleRecord(id) {
    schedule(ms(visit(id).end) + int(55, 90) * MINUTE, () => recordVisit(id));
  }
  function recordVisit(id) {
    const v = visit(id);
    if (v.status !== 'scheduled') return;                                  // cancelled, or waiting for a substitute
    if (now() < ms(v.end) + 50 * MINUTE) return scheduleRecord(id);         // moved or extended since
    // A caregiver misses about one visit in 140; a household that has had none by its own day in the autumn of 2026 has one then.
    const noShowDue = !data.visits.some(x => x.status === 'caregiver_no_show') && now() >= noShowBy;
    if (chance(0.007) || noShowDue) return void apply('porchlight.visit.recorded', {visit_id: id, result: 'caregiver_no_show'});
    const start = ms(v.start), end = ms(v.end);
    let checkIn = start + int(-8, 9) * MINUTE, checkOut = end + int(-9, 12) * MINUTE, anomaly = null;
    const roll = rand();
    if (roll < 0.045) { checkOut = end + int(20, 48) * MINUTE; anomaly = 'late_out'; }
    else if (roll < 0.07) { checkIn = start - int(20, Math.min(45, policy.check_in_early_minutes)) * MINUTE; anomaly = 'early_in'; }
    else if (roll < 0.10) checkOut = end - int(25, 50) * MINUTE;            // left early: billed less
    // The open dispute at the clock needs a record still open for review that billed more than the schedule: the first
    // visit recorded within the last review period of a representative account is checked out late.
    const forced = rep && !closingRecord && now() + policy.dispute_days * DAY > CLOCK_MS + 3 * HOUR;
    if (forced) { checkIn = start + int(-5, 5) * MINUTE; checkOut = end + int(25, 45) * MINUTE; anomaly = 'late_out'; closingRecord = true; }
    checkOut = Math.min(checkOut, now() - MINUTE);
    // The care log: every task of the visit, done or not. Optional tasks are sometimes left; a walk more often in winter.
    const month = Number(localDay(start).slice(5, 7)), cold = month <= 3 || month >= 11;
    const done = v.tasks.map(t => ({name: t.name, done: t.mandatory || !chance(/walk/i.test(t.name) ? (cold ? 0.6 : 0.15) : 0.12)}));
    // The care note: about a third shared with the family (some with a photo), and some (9 to 56 per household) kept for the office only.
    let note = null;
    const kind = rand();
    if (photoNext < photos.length && now() >= photoDue[photoNext]) {
      const photo = photos[photoNext++];
      for (const [task, words] of T.PHOTO_TASKS) if (words.test(photo.note)) for (const t of done) if (task.test(t.name)) t.done = true;
      note = {text: fill(photo.note, F), shared: true, attachments: [{title: photo.title, file: upload(photo.file, 'image/jpeg', fs.readFileSync(path.join(PHOTO_DIR, photo.file)))}]};
    } else if (kind < 0.33) note = {text: careNote(v, done), shared: true};
    else if (kind < 0.39) note = {text: T.say(pick(T.PRIVATE), {...F, n: Math.floor(1e6 * hashUnit(account.slug + '/' + id))}), shared: false};
    // Now and then the nurse follows a concern up with a visit summary (chosen by the household and visit, not drawn).
    if (note && !note.shared && hashUnit(account.slug + '/summary/' + id) < SUMMARY_RATE) {
      const concern = note.text;
      schedule(deskTime(now() + DAY, account.slug + '/summary-time/' + id), () => { if (room()) visitSummary(id, concern); });
    }
    const result = apply('porchlight.visit.recorded', {visit_id: id, result: 'completed', check_in: iso(checkIn), check_out: iso(checkOut), tasks_done: done, ...(note ? {note} : {})});
    assert.ok(result.ok, 'recording ' + id + ': ' + result.message);
    const record = data.records.find(r => r.visit_id === id);
    if (anomaly && rep && !forced && chance(account.rates.dispute)) planDispute(record.id, anomaly, start, end);
  }
  let closingRecord = false;
  const noShowBy = at('2026-08-' + String(int(3, 28)).padStart(2, '0'), '00:00') + int(0, 80) * DAY;

  // ---- Disputes (representative owners only) --------------------------------------------------------------------
  function planDispute(recordId, anomaly, start, end, fate = null) {
    const record = data.records.find(r => r.id === recordId);
    const when = fate ? now() + MINUTE : Math.min(daytime(time.addDays(localDay(ms(record.created_at)), int(1, 4)), 18 * 60, 21 * 60 + 30), ms(record.dispute_until) - HOUR);
    schedule(when, () => {
      const r = data.records.find(x => x.id === recordId);
      // The claim changes only what the anomaly is about: an early check-in claims the scheduled start, a late check-out the
      // scheduled end; the reason is chosen from the texts for that field and states those times.
      const claimedIn = anomaly === 'late_out' ? ms(r.check_in) : start, claimedOut = anomaly === 'early_in' ? ms(r.check_out) : end;
      const facts = {start: clock12(start), end: clock12(end), checkIn: clock12(ms(r.check_in)), checkOut: clock12(ms(r.check_out))};
      const made = call('porchlight.record.dispute', {id: recordId, reason: T.say(pick(textOf('fm-1').dispute[anomaly]), facts), claimed_check_in: iso(claimedIn), claimed_check_out: iso(claimedOut)});
      assert.ok(made.ok || fate !== 'open', account.slug + ': closing dispute ' + made.message);
      if (!made.ok) return;
      const dispute = made.result.dispute, roll = fate === 'open' ? 1 : {upheld: 0.1, rejected: 0.6, withdrawn: 0.9}[fate] ?? disputeFate();
      assert.ok(dispute.claimed_billed_minutes < dispute.billed_minutes_before, account.slug + ': ' + dispute.id + ' claims no less billed time than recorded');
      const decide = now() + int(2, 6) * DAY + int(1, 6) * HOUR;
      if (fate === 'open') return;
      if (roll < 0.52) later(decide, () => {
        const claimed = rules.billedMinutes(claimedIn, claimedOut), billed = data.records.find(x => x.id === recordId).billed_minutes;
        apply('porchlight.agency.dispute_decided', claimed < billed ? {dispute_id: dispute.id, decision: 'upheld', billed_minutes: claimed} : {dispute_id: dispute.id, decision: 'rejected', reason: pick(T.REJECT_REASONS[anomaly])});
      });
      else if (roll < 0.8) later(decide, () => apply('porchlight.agency.dispute_decided', {dispute_id: dispute.id, decision: 'rejected', reason: pick(T.REJECT_REASONS[anomaly])}));
      else later(now() + int(20, 60) * HOUR, () => call('porchlight.dispute.withdraw', {id: dispute.id}));
    });
  }

  // ---- Change requests (move, extend) and extra-visit requests (add) ---------------------------------------------
  const notice = policy.notice_hours * HOUR;
  const openVisits = (fromT, toT) => data.visits.filter(v => statusOf('visit', v) === 'scheduled' && ms(v.start) > fromT && ms(v.start) < toT &&
    localDay(ms(v.start)) <= horizon && !views.pendingChange(data, v.id, ctx.virtual_now) && !views.pendingOffer(data, v.id, ctx.virtual_now));
  const shuffle = list => { const out = [...list]; for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; } return out; };
  const days = (fromDay, toDay) => { const out = []; for (let d = fromDay; d <= toDay && d <= horizon && d <= lib.WINDOW.to; d = time.addDays(d, 1)) out.push(d); return out; };
  const busy = day => data.visits.some(v => v.status !== 'cancelled' && localDay(ms(v.start)) === day);
  function createChange(args, {forcePrivatePay = false} = {}) {
    let made = call('porchlight.change.create', args);
    if (!made.ok && made.code === 'over_authorization' && signedIn().role === 'representative' && (forcePrivatePay || chance(0.75))) made = call('porchlight.change.create', {...args, accept_private_pay: true});
    return made.ok ? made.result.change : null;
  }
  function makeChange({kind = null, fate = null, within = 12, text = null} = {}) {
    // A request left open at the clock may go above the authorization: a representative makes it where there is one.
    const who = (fate === 'pending' && actor('allow_editing_shifts', {representative: true})) || actor('allow_editing_shifts');
    if (!who) return null;
    const t = now(), choice = kind || (rand() < 0.55 ? 'move' : 'extend'), TEXT = textOf(who);
    let change = null;
    as(who, () => {
      for (const v of shuffle(openVisits(t + notice + 2 * HOUR, t + within * DAY)).slice(0, 6)) {
        const start = ms(v.start), end = ms(v.end), length = end - start;
        if (choice === 'extend') {
          const until = iso(end + pick([30, 60, 90]) * MINUTE), drawn = pick(TEXT.extend); // the outline's text replaces the drawn one
          change = createChange({kind: 'extend', visit_id: v.id, end: until, note: text || drawn}, {forcePrivatePay: fate === 'pending'});
        } else {
          const options = shuffle([[0, -120], [0, -60], [0, 60], [0, 120], [1, 0], [-1, 0], [2, 0], [-2, 0]]);
          for (const [shift, minutes] of options.slice(0, 4)) {
            const day = time.addDays(localDay(start), shift), wall = time.localTime(zone, start).slice(11);
            const newStart = at(day, wall) + minutes * MINUTE, minute = (newStart - at(day, '00:00')) / MINUTE;
            if (day > horizon || day > lib.WINDOW.to || minute < 7 * 60 || minute + length / MINUTE > 20 * 60 || Math.min(newStart, start) - notice - HOUR < t) continue;
            // Choir practice ends half an hour before the later start, or begins half an hour after the earlier end (both inside the old visit).
            const facts = {oldStart: clock12(start), oldEnd: clock12(end), newStart: clock12(newStart), newEnd: clock12(newStart + length), oldDay: dayName(start), newDay: dayName(newStart),
              choirUntil: clock12(newStart - 30 * MINUTE), choirFrom: clock12(newStart + length + 30 * MINUTE)};
            change = createChange({kind: 'move', visit_id: v.id, start: iso(newStart), end: iso(newStart + length), note: T.say(pick(TEXT.move[shift ? 'day' : minutes > 0 ? 'later' : 'earlier']), facts)});
            if (change) break;
          }
        }
        if (change) break;
      }
    });
    if (!change || fate === 'pending') return change;
    const roll = {approved: 0.1, declined: 0.6, withdrawn: 0.8}[fate] ?? changeFate(), lapse = ms(change.lapses_at);
    const decideAt = Math.min(t + int(3 * 60, 44 * 60) * MINUTE, lapse - 2 * HOUR);
    if (roll < 0.56 && decideAt > t) later(decideAt, () => decideChange(change.id, 'approved'), lapse - HOUR);
    else if (roll < 0.76 && decideAt > t) later(decideAt, () => decideChange(change.id, 'declined'), lapse - HOUR);
    else if (roll < 0.86) later(Math.min(t + int(2, 30) * HOUR, lapse - HOUR), () => as(who, () => call('porchlight.change.withdraw', {id: change.id})), lapse - HOUR);
    else if (roll < 0.94) later(Math.min(t + int(2, 24) * HOUR, ms(visit(change.visit_id).start) - 30 * HOUR), () => makeOffer({visitId: change.visit_id}), ms(visit(change.visit_id).start) - 6 * HOUR);
    // else: never decided; it lapses at the earlier start.
    return change;
  }
  // ShiftCare's "Request New Service": a service, an optional preferred caregiver, date and time, a description and tasks.
  // Free days come first; on a day with a visit, a slot that does not overlap it.
  function makeAdd({fate = null, within = 14, after = null, named = true, text = null} = {}) {
    const who = (fate === 'pending' && actor('allow_shift_requests', {representative: true})) || actor('allow_shift_requests');
    if (!who) return null;
    const t = now(), TEXT = textOf(who);
    let change = null;
    as(who, () => {
      const candidates = days(localDay(t + notice + 6 * HOUR), localDay(t + within * DAY)).filter(d => !after || d >= after);
      const ordered = [...shuffle(candidates.filter(d => !busy(d))), ...shuffle(candidates.filter(busy))];
      for (const day of ordered.slice(0, 6)) {
        const service = chance(0.6) ? serviceOf() : pick(policy.services), length = pick([120, 150, 180]);
        const slots = shuffle(['09:00', '10:00', '13:00', '14:00', '15:00']).map(hhmm => at(day, hhmm))
          .filter(s => s - notice - HOUR >= t && !checks.overlapping(data, iso(s - 30 * MINUTE), iso(s + length * MINUTE + 30 * MINUTE), null));
        if (!slots.length) continue;
        const preferred = chance(0.45) ? pick(account.roster.filter(c => !marked('do_not_send').includes(c))) : null;
        const tasks = service.tasks.filter(task => task.mandatory || chance(0.7));
        const drawn = pick(TEXT.add); // the outline's text replaces the drawn one
        // A name of the family's own for some of them, and for a household with another address some at that address (chosen
        // by the household and the time, not drawn).
        const place = {...(!text && hashUnit(account.slug + '/shift-name/' + slots[0]) < 0.3 ? {shift_name: 'Extra ' + service.name.toLowerCase()} : {}),
          ...(account.other_address && hashUnit(account.slug + '/address/' + slots[0]) < 0.4 ? {address: account.other_address} : {})};
        change = createChange({kind: 'add', start: iso(slots[0]), end: iso(slots[0] + length * MINUTE), service: service.name, description: text || drawn, tasks, ...place,
          ...(preferred && named ? {caregiver_id: preferred} : {})}, {forcePrivatePay: fate === 'pending'});
        if (change) break;
      }
    });
    if (!change) return null;
    // Sometimes the family updates the request before the agency looks at it (ShiftCare's "Update Service").
    const updateAt = t + int(1, 8) * HOUR;
    if (chance(0.2)) later(updateAt, () => {
      const current = data.changes.find(c => c.id === change.id);
      if (statusOf('change', current) !== 'pending') return;
      const shift = pick([-60, 60]) * MINUTE, s = ms(current.start) + shift, e = ms(current.end) + shift;
      // Updating needs allow_editing_shifts: a member without it leaves it to the owner.
      as(data.family.find(m => m.id === who).access.allow_editing_shifts ? who : 'fm-1', () => call('porchlight.change.update', chance(0.5) ? {id: change.id, start: iso(s), end: iso(e)} : {id: change.id, caregiver_id: pick(account.roster.filter(c => !marked('do_not_send').includes(c)))}));
    }, ms(change.lapses_at) - 4 * HOUR);
    if (fate === 'pending') return change;
    const roll = {approved: 0.1, declined: 0.7, withdrawn: 0.9}[fate] ?? addFate(), lapse = ms(change.lapses_at);
    const decideAt = Math.min(office(t + int(10 * 60, 40 * 60) * MINUTE), lapse - 2 * HOUR);
    if (roll < 0.6 && decideAt > updateAt) later(decideAt, () => decideChange(change.id, 'approved'), lapse - HOUR);
    else if (roll < 0.8 && decideAt > updateAt) later(decideAt, () => decideChange(change.id, 'declined'), lapse - HOUR);
    else later(Math.min(t + int(12, 40) * HOUR, lapse - HOUR), () => as(who, () => call('porchlight.change.withdraw', {id: change.id})), lapse - HOUR);
    return change;
  }
  function decideChange(id, decision) {
    const change = data.changes.find(c => c.id === id);
    if (statusOf('change', change) !== 'pending') return;
    if (decision === 'approved') {
      const free = account.roster.filter(c => !marked('do_not_send').includes(c));
      const caregiver = change.kind === 'add' ? (change.caregiver_id && free.includes(change.caregiver_id) ? change.caregiver_id : pick(free)) : undefined;
      const result = apply('porchlight.agency.change_decided', caregiver ? {change_id: id, decision, caregiver_id: caregiver} : {change_id: id, decision});
      if (result.ok) {
        const done = data.changes.find(c => c.id === id);
        if (done.result_visit_id) scheduleRecord(done.result_visit_id);
        return;
      }
    }
    apply('porchlight.agency.change_decided', {change_id: id, decision: 'declined', reason: pick(T.DECLINE_REASONS[change.kind])});
  }

  // ---- Care plan requests ------------------------------------------------------------------------------------------
  const plansAsked = new Set();   // the places in PLAN_REQUESTS already used by this household
  function makePlan({fate = null} = {}) {
    const who = actor('allow_shift_requests');
    if (!who) return null;
    const pattern = patternFor(mondayOf(now())), slot = pick(pattern), service = serviceOf(slot[4]);
    rand();   // a draw an earlier text used, kept so that the rest of the household stays as it was
    const facts = {...formsOf(who), day: time.dayName(time.addDays('2024-12-30', slot[0] - 1)), service: service.name};
    // A request the household has already made is replaced by the next one in list order that it has not (no extra draw).
    const drawn = Math.floor(rand() * T.PLAN_REQUESTS.length), chosen = T.PLAN_REQUESTS.map((_, j) => (drawn + j) % T.PLAN_REQUESTS.length).find(j => !plansAsked.has(j));
    if (chosen === undefined) return null;
    const text = T.say(T.PLAN_REQUESTS[chosen], facts);
    const made = as(who, () => call('porchlight.plan_change.create', {description: text}));
    if (!made.ok) return null;
    plansAsked.add(chosen);
    const id = made.result.plan_change.id;
    if (fate === 'pending') return id;
    const roll = {approved: 0.1, declined: 0.7, withdrawn: 0.9}[fate] ?? planFate(), decideAt = office(now() + int(20, 100) * HOUR);
    if (roll < 0.6) later(decideAt, () => apply('porchlight.agency.plan_change_decided', {plan_change_id: id, decision: 'approved', reason: pick(T.PLAN_APPROVED)}));
    else if (roll < 0.8) later(decideAt, () => apply('porchlight.agency.plan_change_decided', {plan_change_id: id, decision: 'declined', reason: pick(T.PLAN_DECLINED)}));
    else later(now() + int(6, 40) * HOUR, () => as(who, () => call('porchlight.plan_change.withdraw', {id})));
    return id;
  }

  // ---- Substitute offers ----------------------------------------------------------------------------------------
  let offerSeq = 0;
  function makeOffer({visitId = null, fate = null, respondBy = null} = {}) {
    const t = now(), forced = {accepted: 0.1, declined: 0.7, expired: 0.8}[fate];
    // An offer made for a missing outcome looks further ahead: a household with two visits a week may have none in 80 hours.
    const candidates = visitId ? [visit(visitId)].filter(v => ['scheduled', 'unfilled'].includes(statusOf('visit', v)) && ms(v.start) > t + 4 * HOUR && !views.pendingOffer(data, v.id, ctx.virtual_now))
      : shuffle(openVisits(t + 20 * HOUR, t + (forced === undefined ? 80 * HOUR : 6 * DAY)));
    const v = candidates[0];
    if (!v) return null;
    const avoid = marked('do_not_send').filter(c => c !== v.caregiver_id);
    const others = account.roster.filter(c => c !== v.caregiver_id && !avoid.includes(c));
    const caregiver = forced === undefined && avoid.length && chance(0.2) ? pick(avoid) : pick(others);
    const by = respondBy || quarterDown(Math.min(ms(v.start) - HOUR, waking(t + int(6, 30) * HOUR)));
    if (by <= t + 30 * MINUTE) return null;
    const id = 'of-' + (++offerSeq);
    if (!apply('porchlight.agency.substitute_offered', {offer_id: id, visit_id: v.id, caregiver_id: caregiver, respond_by: iso(by)}).ok) return null;
    if (fate === 'pending') return id;
    const dns = marked('do_not_send').includes(caregiver), roll = forced ?? (dns ? rand() : offerFate());
    const answerAt = t + Math.floor(uniform(0.1, 0.9) * (by - t) / MINUTE) * MINUTE;
    const agencyAfter = (from, then) => { const latest = ms(v.start) - 45 * MINUTE; if (latest > from + 30 * MINUTE) later(from + Math.floor(uniform(0.2, 0.8) * (latest - from) / MINUTE) * MINUTE, then, latest); };
    const reassign = () => {
      const target = visit(v.id), status = statusOf('visit', target);
      if (!['awaiting_substitute', 'unfilled'].includes(status)) return;
      const choices = account.roster.filter(c => c !== caregiver && !marked('do_not_send').includes(c));
      apply('porchlight.agency.visit_changed', {action: 'reassign', visit_id: v.id, caregiver_id: pick(choices)});
    };
    if (!dns && roll < 0.58) {
      later(answerAt, () => {
        let made = call('porchlight.offer.respond', {id, answer: 'accept'});
        if (!made.ok && made.code === 'over_authorization' && rep) made = call('porchlight.offer.respond', {id, answer: 'accept', accept_private_pay: true});
        if (!made.ok && made.code === 'over_authorization') { call('porchlight.offer.respond', {id, answer: 'decline'}); agencyAfter(now(), reassign); }
      }, by);
    } else if (roll < (dns ? 0.8 : 0.76)) {
      later(answerAt, () => { if (call('porchlight.offer.respond', {id, answer: 'decline'}).ok && chance(0.6)) agencyAfter(now(), reassign); }, by);
    } else if (roll < (dns ? 1 : 0.88)) {
      if (chance(0.5)) agencyAfter(by + MINUTE, reassign);   // expired; the agency sometimes finds someone else
    } else {
      later(answerAt, reassign, by - 15 * MINUTE);   // the agency reassigns before the answer: the offer is withdrawn
    }
    return id;
  }

  // ---- Cancellations, shortenings, agency changes ----------------------------------------------------------------
  function familyCancel({late: forceLate = false} = {}) {
    const who = actor('cancel_services', {representative: forceLate});
    if (!who) return;
    as(who, () => {
      const t = now(), late = forceLate || (signedIn().role === 'representative' && chance(0.3));
      const pool = late ? openVisits(t + 2 * HOUR, t + notice - HOUR) : openVisits(t + notice + HOUR, t + 9 * DAY);
      const v = shuffle(pool)[0];
      if (!v) return;
      call('porchlight.visit.cancel', {id: v.id, reason: pick(textOf(who).cancel)});
    });
  }
  function familyShorten() {
    const who = actor('allow_editing_shifts');
    if (!who) return;
    as(who, () => {
      const t = now();
      const v = shuffle(openVisits(t + 3 * HOUR, t + 8 * DAY).filter(x => rules.minutesBetween(x.start, x.end) >= policy.minimum_visit_minutes + 30))[0];
      if (!v) return;
      const cut = Math.min(pick([30, 60]), rules.minutesBetween(v.start, v.end) - policy.minimum_visit_minutes);
      call('porchlight.visit.shorten', {id: v.id, end: iso(ms(v.end) - cut * MINUTE)});
    });
  }
  function agencyRetime() {
    const t = now(), v = shuffle(openVisits(t + DAY, t + 6 * DAY))[0];
    if (!v) return;
    const shift = pick([-60, -30, 30, 60]) * MINUTE;
    apply('porchlight.agency.visit_changed', {action: 'retime', visit_id: v.id, start: iso(ms(v.start) + shift), end: iso(ms(v.end) + shift)});
  }
  function agencyCreate({from = null, to = null} = {}) {
    const t = now(), day = shuffle(days(from || localDay(t + 2 * DAY), to || localDay(t + 9 * DAY)).filter(d => !busy(d)))[0];
    if (!day) return;
    const start = at(day, pick(['09:00', '10:00', '13:00'])), id = freeVisitId(), service = serviceOf();
    const caregiver = pick(account.roster.filter(c => !marked('do_not_send').includes(c)));
    if (apply('porchlight.agency.visit_changed', {action: 'create', visit_id: id, start: iso(start), end: iso(start + pick([120, 180]) * MINUTE), caregiver_id: caregiver,
      service: service.name}).ok) scheduleRecord(id);
  }

  // ---- Messages ---------------------------------------------------------------------------------------------------
  let agencyMessages = 0, trialMessageSent = false;
  const trialMessage = account.trial && account.trial.message;
  const coordinator = policy.staff[0], scheduler = policy.staff[1];
  // When a person opens a conversation after a message, how soon, and whether they react to it are chosen by the household
  // and the message (hashUnit), not drawn. A reading falls between 07:00 and 21:30; one after the clock has not happened.
  const readAt = (t, key, span) => {
    const when = t + 5 * MINUTE + Math.floor(hashUnit(key) ** 2 * span / MINUTE) * MINUTE, day = localDay(when), minute = (when - at(day, '00:00')) / MINUTE;
    const extra = Math.floor(hashUnit(key + '/minute') * 90) * MINUTE;
    return minute < 7 * 60 ? at(day, '07:00') + extra : minute > 21 * 60 + 30 ? at(time.addDays(day, 1), '07:00') + extra : when;
  };
  // In the two weeks before the seed clock the owner has not opened every message yet (about a third are left, chosen by
  // the household and message), so that some portals open with an unread message and others with none.
  const LEFT_FROM = at('2026-12-14', '00:00');
  const left = message => message.member_id === 'fm-1' && now() >= LEFT_FROM && hashUnit(account.slug + '/left/' + message.id) < 1 / 3;
  function familyReads(message) {
    const reader = message.member_id, key = account.slug + '/read/' + message.id + '/' + reader;
    if (left(message)) return;
    schedule(readAt(now(), key, (reader === 'fm-1' ? 2 : 5) * DAY), () => as(reader, () => {
      assert.ok(call('porchlight.messages.mark_read', {staff_id: message.staff_id}).ok, 'reading ' + message.id);
      if (hashUnit(key + '/reacts') < 0.1) assert.ok(call('porchlight.message.react', {id: message.id, reaction: hashUnit(key + '/which') < 0.8 ? 'thumbs_up' : 'heart_eyes'}).ok, 'reacting to ' + message.id);
    }));
  }
  // The agency writes to one member: its answer to the member who wrote, everything else to the owner of the account.
  const agencySay = (staff, text, to = 'fm-1') => {
    const sent = apply('porchlight.agency.message_sent', {message_id: 'msg-a' + (++agencyMessages), staff_id: staff.id, member_id: to, text});
    if (sent.ok) familyReads(data.messages.at(-1));
    return sent;
  };
  function appointmentCard(facts, day) {
    const what = facts.clinic[0].toUpperCase() + facts.clinic.slice(1);
    const bytes = pdf({title: 'Appointment card, ' + account.client.name, lines: [{text: what + ': appointment card', size: 13, bold: true}, {text: 'Patient: ' + account.client.name, gap: 10},
      {text: time.dayName(day) + ', ' + longDate(day) + ' at ' + facts.time}, {text: 'Please arrive ten minutes early and bring the medication list.', gap: 10}]});
    return upload('appointment-' + facts.clinic.replace(/ /g, '-') + '-' + day + '.pdf', 'application/pdf', bytes);
  }
  function familyMessage() {
    const who = actor('view_timeline');
    if (!who) return;
    const t = now(), soon = shuffle(openVisits(t + 12 * HOUR, t + 7 * DAY));
    const [kind, text] = pick(T.FAMILY_MESSAGES);
    // An appointment is on a working day; the other messages are about the first visit of the shuffled list.
    const working = v => { const day = localDay(ms(v.start)); return !HOLIDAYS[day] && ![0, 6].includes(new Date(day + 'T12:00:00Z').getUTCDay()); };
    const upcoming = (kind === 'appointment' && soon.find(working)) || soon[0];
    if (!upcoming && ['who', 'remind', 'supplies', 'thanks', 'appointment'].includes(kind)) return;
    const cgFirst = upcoming ? caregiverName(upcoming.caregiver_id).split(' ')[0] : null;
    const apptDay = upcoming ? localDay(ms(upcoming.start)) : null, apptTime = upcoming ? Math.max(ms(upcoming.start) - int(1, 2) * HOUR, at(apptDay, '08:00')) : null;   // clinics open at 8:00
    // Back after two hours, or after one when the visit begins early, so that the caregiver still finds the client at home.
    const back = upcoming ? apptTime + (ms(upcoming.start) < at(apptDay, '09:00') ? 1 : 2) * HOUR : null;
    const facts = {...formsOf(who), day: upcoming ? dayName(ms(upcoming.start)) : null, cgFirst, reminder: pick(T.REMINDERS), supply: pick(T.SUPPLIES), clinic: pick(T.CLINICS), thanks: pick(T.THANKS),
      date: shortDay(apptDay || localDay(t + int(3, 10) * DAY)), time: apptTime ? clock12(apptTime) : null, until: back ? clock12(back) : null,
      n: Math.floor(1e6 * hashUnit(account.slug + '/message/' + t))};
    const staff = kind === 'who' ? scheduler : coordinator;
    // The outline's trial message replaces the sender and text of the message drawn at its time (after every draw).
    const trial = trialMessage && iso(t).slice(0, 16) === trialMessage[0] + 'T' + trialMessage[1] ? trialMessage : null;
    if (trial) trialMessageSent = true;
    // Some appointment messages carry the clinic's card (chosen by the household and the time, not drawn).
    const card = kind === 'appointment' && !trial && hashUnit(account.slug + '/card/' + t) < 0.5 ? appointmentCard(facts, apptDay) : null;
    const writer = trial ? trial[2] : who;
    const sent = as(writer, () => call('porchlight.message.send', {staff_id: staff.id, text: trial ? trial[3] : T.say(text, facts), ...(card ? {attachments: [card]} : {})}));
    if (!sent.ok) return;
    // The office reads a message when it answers (see below); a thank-you is often answered with a reaction as well.
    const thanked = kind === 'thanks' && !trial && hashUnit(account.slug + '/thanked/' + sent.result.message.id) < 0.6 ? sent.result.message.id : null;
    later(office(t + int(20, 300) * MINUTE), () => {
      if (thanked) assert.ok(apply('porchlight.agency.message_read', {message_id: thanked, reaction: hashUnit(thanked + '/' + account.slug) < 0.7 ? 'heart_eyes' : 'thumbs_up'}).ok, 'reading ' + thanked);
      const v = upcoming && visit(upcoming.id);
      if (kind === 'who' && (!v || statusOf('visit', v) !== 'scheduled')) return void agencySay(staff, 'There is no visit on ' + facts.day + ' at the moment; I will call you.', writer);
      agencySay(staff, T.say(T.REPLIES[kind], {...facts, cgName: v && v.caregiver_id ? displayName(caregiverName(v.caregiver_id)) : null, start: v ? clock12(ms(v.start)) : null, end: v ? clock12(ms(v.end)) : null,
        period: account.documents.receipts === 'quarterly' ? 'quarter' : 'half-year'}), writer);
    });
  }
  function announcements() {
    for (const [day, name] of Object.entries(HOLIDAYS)) if (day > '2025-01-10' && chance(0.7)) schedule(office(at(time.addDays(day, -int(6, 9)), '08:00')), () => agencySay(coordinator, T.say(T.ANNOUNCE.holiday, {date: shortDay(day), holiday: name})));
    for (const [from, to] of [['2025-01-06', '2025-02-28'], ['2025-12-01', '2026-02-27'], ['2026-12-01', '2026-12-20']]) {
      for (let k = 0; k < 2; k++) {
        const day = time.addDays(from, int(0, (Date.parse(to) - Date.parse(from)) / DAY));
        schedule(office(at(time.addDays(day, -1), '08:00')), () => agencySay(scheduler || coordinator, T.say(T.ANNOUNCE.snow, {day: time.dayName(day)})));
      }
    }
    for (const year of ['2025', '2026']) {
      const flu = time.addDays(year + '-10-01', int(8, 20));
      schedule(office(at(time.addDays(flu, -10), '09:00')), () => agencySay(policy.staff.at(-1), T.say(T.ANNOUNCE.flu, {...F, date: shortDay(flu)})));
      schedule(office(at(year + '-05-0' + int(4, 8), '09:00')), () => agencySay(coordinator, T.ANNOUNCE.survey({n: Math.floor(1e6 * hashUnit(policy.name + '/' + year))})));
    }
  }

  // ---- Documents --------------------------------------------------------------------------------------------------
  let documents = 0;
  const approvedPlans = since => data.plan_changes.filter(p => p.status === 'approved' && ms(p.decided_at) > since);
  function header(title, day) {
    return [{text: policy.name, size: 15, bold: true}, {text: policy.phone + '   ' + policy.email, size: 9},
      {text: title, size: 13, bold: true, gap: 14}, {text: 'Client: ' + account.client.name + '   Date of birth: ' + longDate(account.client.date_of_birth), size: 10, gap: 4},
      {text: 'Address: ' + account.client.address, size: 10}, {text: 'Date: ' + longDate(day), size: 10}];
  }
  function share(category, title, name, lines, visitId = null) {
    const day = localDay(now());
    const bytes = pdf({title: title + ', ' + account.client.name, lines: [...header(title, day), ...lines]});
    const done = apply('porchlight.agency.document_shared', {document_id: 'doc-' + (++documents), title, category, file: upload(name + '.pdf', 'application/pdf', bytes),
      ...(visitId ? {visit_id: visitId} : {})});
    assert.ok(done.ok, account.slug + ': document ' + name);
  }
  const section = text => ({text, bold: true, size: 11, gap: 10});
  // A nurse's follow-up of a concern a caregiver noted for the office.
  function visitSummary(visitId, concern) {
    const v = visit(visitId), day = localDay(ms(v.start)), name = 'visit-summary-' + day;
    if (data.documents.some(d => d.filename === name + '.pdf')) return;
    const nurse = policy.staff.find(s => /Nurse|Care Manager|Coordinator/.test(s.title)) || coordinator;
    const followUp = ['called the family and checked on ' + first + ' at the next visit. No further action needed; the caregivers will keep an eye on it.',
      'visited ' + first + ' two days later. The family agreed to the steps below.', 'spoke with ' + first + ' and the family by phone and updated the care plan notes.'];
    share('visit_summary', 'Visit summary, ' + longDate(day), name, [
      section('What the caregiver noted'), {text: concern, indent: 12},
      section('Follow-up'), {text: nurse.name + ' ' + followUp[Math.floor(followUp.length * hashUnit(account.slug + '/follow/' + visitId))], indent: 12}], v.id);
  }
  function schedulePart(monday) {
    return patternFor(monday).map(([weekday, from, to, caregiver, key]) => {
      const day = time.addDays('2024-12-30', weekday - 1);
      return {text: time.dayName(day) + '  ' + clock12(at(day, from)) + ' to ' + clock12(at(day, to)) + '  ' + serviceOf(key).name + '  (' + displayName(CAREGIVERS[caregiver][0]) + ')', indent: 12};
    });
  }
  function servicesPart(monday) {
    const used = [...new Set(patternFor(monday).map(slot => slot[4] || account.service))].map(serviceOf);
    return used.flatMap(s => [{text: s.name + ': ' + s.description, indent: 12, gap: 2},
      ...s.tasks.map(task => ({text: '- ' + task.name + (task.mandatory ? '' : ' (when possible)'), indent: 24}))]);
  }
  let lastPlan = START;
  function carePlan(title, name) {
    const monday = mondayOf(now()), changes = approvedPlans(lastPlan);
    lastPlan = now();
    share('care_plan', title, name, [
      section('About ' + first), {text: account.client.notes, indent: 12},
      section('Weekly schedule'), ...schedulePart(time.addDays(monday, 7)),
      section('Services and tasks'), ...servicesPart(time.addDays(monday, 7)),
      ...(changes.length ? [section('Changes requested by the family since the last plan'), ...changes.map(p => ({text: '- ' + p.description, indent: 12}))] : []),
      section('Family contacts'), ...data.family.map(m => ({text: m.name + ' (' + m.relationship + '), ' + m.email, indent: 12})),
      {text: 'Prepared by ' + coordinator.name + ', ' + coordinator.title + '.', gap: 14}
    ]);
  }
  // Documents the agency always shares are planned with planDoc, which counts those still to come; the ones it adds now
  // and then (a medication list update after an assessment, a visit summary) are shared only while the household stays
  // within its own number of documents, DOC_CAP: 17 to 20, chosen by the household (see hashUnit).
  let docsDue = 0;
  const DOC_CAP = 20 - Math.floor(4 * hashUnit(account.slug + '/documents'));
  function planDoc(t, run) {
    if (t > CLOCK_MS) return;
    docsDue++;
    schedule(t, () => { docsDue--; run(); });
  }
  const room = () => data.documents.length + docsDue < DOC_CAP;
  function documentsPlan() {
    const assessor = policy.staff.find(s => /Nurse|Care Manager|Coordinator/.test(s.title)) || coordinator;
    const signDay = time.addDays(openDay, 1);
    planDoc(office(docAt(signDay, '09:00', 150, 'agreement')), () => share('consent', 'Service agreement', 'service-agreement', [
      section('Parties'), {text: policy.name + ' and ' + account.client.name + ', represented by ' + account.owner.name + ' (' + account.relationship + ').', indent: 12},
      section('Services'), {text: 'Home care visits as set out in the care plan, from ' + longDate(openDay) + '. Visits are paid by ' + account.payer + ' (authorization ' + account.reference + ') up to the authorized hours each week.', indent: 12},
      section('Charges and cancellations'),
      {text: 'Time above the weekly authorization is private pay at ' + money(policy.hourly_rate_cents) + ' an hour, charged only when the family agrees to it in advance.', indent: 12},
      {text: 'Visits last at least ' + policy.minimum_visit_minutes / 60 + ' hours. A visit cancelled less than ' + policy.notice_hours + ' hours before it starts is charged for its full length at the hourly rate.', indent: 12},
      {text: 'Recorded visit times can be disputed within ' + policy.dispute_days + ' days. Caregivers may check in up to ' + policy.check_in_early_minutes + ' minutes early.', indent: 12},
      section('Signatures'), {text: account.owner.name + ', for the client: signed ' + longDate(signDay) + '.', indent: 12}, {text: coordinator.name + ', ' + coordinator.title + ': signed ' + longDate(signDay) + '.', indent: 12}
    ]));
    planDoc(office(docAt(signDay, '11:00', 240, 'first-plan')), () => carePlan('Care plan, effective ' + longDate(openDay), 'care-plan-' + openDay.slice(0, 7)));
    const meds = (title, name) => share('medication_list', title, name, [
      section('Medications'), ...account.medications.map(([drug, dose, when, purpose]) => ({text: drug + ' ' + dose + ': ' + when + ' (' + purpose + ')', indent: 12})),
      section('Allergies'), {text: /Allergic to ([^.]+)/.exec(account.client.notes)?.[0] || 'No known drug allergies.', indent: 12},
      {text: 'Caregivers remind and record; they do not give injections or change doses. Checked by ' + assessor.name + '.', gap: 12}]);
    planDoc(office(docAt(time.addDays(openDay, 8), '09:00', 420, 'first-medications')), () => meds('Medication list', 'medications-' + openDay.slice(0, 7)));
    if (account.documents.receipts === 'half-yearly') planDoc(office(docAt(time.addDays('2026-02-09', Math.floor(5 * hashUnit(account.slug + '/doc-day/medications-2026-02'))), '08:45', 420, 'medications-2026-02')), () => meds('Medication list, updated ' + longDate(localDay(now())), 'medications-2026-02'));
    // An assessment a week before each new authorization, and a care plan update after it. Its name gives the months
    // since the previous authorization was issued, which differ between households.
    const WORDS = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];
    const monthsBetween = (a, b) => Math.max(1, Math.min(12, Math.round((Date.parse(b) - Date.parse(a)) / (30.44 * DAY))));
    account.authorizations.slice(1).forEach(([issued, , from, hours], k) => {
      const since = monthsBetween(account.authorizations[k][0], issued);
      const nextIssued = account.authorizations[k + 2]?.[0], until = monthsBetween(issued, nextIssued || time.addDays(issued, since * 30));
      const assessed = office(docAt(time.addDays(issued, -int(5, 9)), '09:00', 360, 'assessment/' + issued));
      // After some assessments the nurse also updates the medication list (chosen by the household and date, not drawn).
      if (hashUnit(account.slug + '/medications/' + issued) < 0.3) schedule(deskTime(assessed + DAY, account.slug + '/medications-time/' + issued),
        () => { if (room()) meds('Medication list, updated ' + longDate(localDay(now())), 'medications-' + localDay(now())); });
      planDoc(assessed, () => share('assessment', WORDS[since] + '-month assessment, ' + longDate(localDay(now())), 'assessment-' + issued.slice(0, 7), [
        section('Assessed by'), {text: assessor.name + ', ' + assessor.title + ', at the client\'s home.', indent: 12},
        section('Observations'), {text: account.client.notes, indent: 12},
        {text: 'Visits completed in the last ' + WORDS[since].toLowerCase() + (since === 1 ? ' month: ' : ' months: ') + data.visits.filter(v => statusOf('visit', v) === 'completed' && ms(v.start) > now() - Math.floor(since * 365 / 12) * DAY).length + '.', indent: 12},
        section('Recommendation'), {text: hours + ' hours of home care a week from ' + longDate(from) + ', requested from ' + account.payer + '.', indent: 12},
        {text: 'Next review in about ' + WORDS[until].toLowerCase() + (until === 1 ? ' month.' : ' months.'), gap: 12}]));
      planDoc(office(docAt(time.addDays(issued, int(1, 3)), '09:30', 390, 'plan/' + issued)), () => carePlan('Care plan, effective ' + longDate(from), 'care-plan-' + issued.slice(0, 7)));
    });
    // Private-pay receipts after each quarter or half-year, from the App's own weekly totals.
    const periods = account.documents.receipts === 'quarterly'
      ? [['2025-01', '2025-03'], ['2025-04', '2025-06'], ['2025-07', '2025-09'], ['2025-10', '2025-12'], ['2026-01', '2026-03'], ['2026-04', '2026-06'], ['2026-07', '2026-09']]
      : [['2025-01', '2025-06'], ['2025-07', '2025-12'], ['2026-01', '2026-06']];
    for (const [fromMonth, toMonth] of periods) {
      const next = time.addDays(toMonth + '-28', 7).slice(0, 7) + '-0' + int(4, 8);
      planDoc(office(docAt(next, '09:00', 420, 'receipt/' + fromMonth)), () => {
        const weeks = [];
        for (let monday = mondayOf(at(fromMonth + '-01', '12:00')); monday <= toMonth + '-31'; monday = time.addDays(monday, 7)) {
          if (monday.slice(0, 7) < fromMonth) continue;
          const totals = rules.weekTotals(data, monday, ctx.virtual_now);
          if (totals.amount_due_cents > 0) weeks.push([monday, totals]);
        }
        const total = weeks.reduce((n, [, w]) => n + w.amount_due_cents, 0);
        if (!total) return;                                                 // nothing charged in the period: no receipt
        const label = MONTHS[Number(fromMonth.slice(5)) - 1] + ' to ' + MONTHS[Number(toMonth.slice(5)) - 1] + ' ' + toMonth.slice(0, 4);
        share('receipt', 'Private-pay receipt, ' + label, 'receipt-' + fromMonth + '-' + toMonth.slice(5), [
          section('Charges'), ...weeks.map(([monday, w]) => ({text: 'Week of ' + longDate(monday) + ': ' + (w.private_pay_minutes ? w.private_pay_minutes + ' minutes above the authorization, ' + money(w.private_pay_cents) : '') +
            (w.private_pay_minutes && w.late_cancellation_fees_cents ? '; ' : '') + (w.late_cancellation_fees_cents ? 'late-cancellation fees ' + money(w.late_cancellation_fees_cents) : ''), indent: 12})),
          section('Total'), {text: money(total) + ', paid by card on file. Thank you.', indent: 12}]);
      });
    }
    const holidayTitle = {'Hollowbrook Home Companions': 'Holiday office hours 2025', 'Thistlewick Home Aides': 'Winter office closures 2025-2026',
      'Bramblecote Care at Home': 'Office closed over the holidays'}[policy.name] || 'Holiday office hours 2025';
    const letterDay = time.addDays('2025-11-10', Math.floor(8 * hashUnit(policy.name + '/holiday-letter')));
    if (account.documents.holiday_letter !== false) planDoc(office(at(letterDay, '13:00') + Math.floor(50 * hashUnit(policy.name + '/holiday-letter-time')) * MINUTE + Math.floor(10 * hashUnit(account.slug + '/holiday-letter')) * MINUTE), () => share('letter', holidayTitle, 'letter-holidays-2025', [
      {text: 'Dear ' + account.owner.name.split(' ')[0] + ',', gap: 12},
      {text: 'Our office will be closed on the days below. Visits on those days are cancelled, and you are not charged for them. Call the on-call line in an emergency.', gap: 6},
      ...Object.entries(HOLIDAYS).filter(([day]) => day >= '2025-11-20' && day <= '2026-01-05').map(([day, name]) => ({text: longDate(day) + ': ' + name, indent: 12})),
      {text: 'With best wishes for the season,', gap: 12}, {text: coordinator.name + ', ' + coordinator.title}]));
    // A nurse's follow-up of a concern a caregiver noted for the office.
    // It follows a concern noted in the three weeks before, so that the summary is close to its visit.
    if (account.documents.receipts === 'half-yearly') planDoc(office(docAt(time.addDays('2026-03-02', Math.floor(21 * hashUnit(account.slug + '/doc-day/summary'))), '09:00', 420, 'summary')), () => {
      const concern = data.notes.filter(n => !n.shared && ms(n.created_at) < now() - 2 * DAY && ms(n.created_at) > now() - 21 * DAY).at(-1);
      if (concern) visitSummary(concern.visit_id, concern.text);
    });
  }

  // Plan the family's and the agency's actions over the two years: a mean number of weeks between two of each kind.
  const span = (at('2026-12-20', '00:00') - at('2025-01-06', '00:00'));
  function spread(weeks, run, from = 8 * 60, to = 21 * 60) {
    const n = Math.round(span / (weeks * 7 * DAY));
    for (let k = 0; k < n; k++) {
      const day = time.addDays('2025-01-06', Math.floor((k + rand()) * span / n / DAY));
      schedule(daytime(day, from, to), run);
    }
  }
  spread(account.rates.change, () => makeChange());
  spread(account.rates.add, () => makeAdd());
  spread(account.rates.plan, () => makePlan(), 9 * 60, 21 * 60);
  spread(account.rates.offer, () => makeOffer(), 6 * 60, 18 * 60);
  spread(account.rates.cancel, familyCancel);
  spread(account.rates.shorten, familyShorten);
  spread(account.rates.retime, agencyRetime, 9 * 60, 17 * 60);
  spread(account.rates.create, agencyCreate, 9 * 60, 17 * 60);
  spread(account.rates.message, familyMessage, 8 * 60, 21 * 60);
  announcements();
  documentsPlan();
  for (const [issued, hhmm, from, hours, until] of account.authorizations.slice(1)) {
    schedule(at(issued, hhmm), () => assert.ok(apply('porchlight.authorization.updated', until ? {weekly_hours: hours, from, until} : {weekly_hours: hours, from}).ok, 'authorization ' + from));
  }
  for (const [date, hhmm, id, mark, note] of account.marks) schedule(at(date, hhmm), () => assert.ok(call('porchlight.caregiver.mark', {id, mark, note}).ok, 'mark ' + id));
  // Each status a reader looks for, whatever the draws: a request or offer with a status no draw has reached yet is made
  // with that outcome in the autumn, tried on three dates.
  const missing = {
    plan: s => !data.plan_changes.some(p => p.status === s), change: s => !data.changes.some(c => c.kind !== 'add' && statusOf('change', c) === s),
    offer: s => !data.offers.some(o => statusOf('offer', o) === s), add: s => !data.changes.some(c => c.kind === 'add' && statusOf('change', c) === s)
  };
  const make = {plan: fate => makePlan({fate}), change: fate => makeChange({fate}), offer: fate => makeOffer({fate}), add: fate => makeAdd({fate})};
  [['plan', 'declined'], ['plan', 'approved'], ['change', 'withdrawn'], ['change', 'declined'], ['change', 'approved'], ['offer', 'accepted'], ['offer', 'declined'], ['offer', 'expired'],
    ['add', 'approved'], ['add', 'declined']]
    .forEach(([kind, fate], k) => ['2026-09-14', '2026-10-19', '2026-11-16'].forEach(monday => schedule(at(time.addDays(monday, k % 5), '18:00') + k * 7 * MINUTE,
      () => { if (missing[kind](fate)) make[kind](fate); })));
  // Five to ten requests a year (new services and care plan changes): a year short of six by the autumn gets an extra-visit
  // request if it has none yet, otherwise a care plan request.
  const requestsIn = year => data.changes.filter(c => c.kind === 'add' && localDay(ms(c.created_at)).startsWith(year)).length +
    data.plan_changes.filter(c => localDay(ms(c.created_at)).startsWith(year)).length;
  const addsIn = year => data.changes.filter(c => c.kind === 'add' && localDay(ms(c.created_at)).startsWith(year)).length;
  for (const year of ['2025', '2026']) for (const date of ['-10-21', '-11-18']) schedule(at(year + date, '19:40'), () => { if (requestsIn(year) < 6) (addsIn(year) ? makePlan() : makeAdd()); });
  // A representative's account has every outcome of a dispute: a missing one is made on a recent record that was checked in
  // early or out late, tried on three dates.
  const disputeClaim = r => { const v = visit(r.visit_id), early = ms(r.check_in) < ms(v.start), late = ms(r.check_out) > ms(v.end);
    return {v, anomaly: early && late ? 'both' : early ? 'early_in' : late ? 'late_out' : null,
      billed: rules.billedMinutes(iso(early ? ms(v.start) : ms(r.check_in)), iso(late ? ms(v.end) : ms(r.check_out)))}; };
  if (rep) ['upheld', 'rejected', 'withdrawn'].forEach((fate, k) => ['2026-09-21', '2026-10-26', '2026-11-23'].forEach(monday => schedule(at(time.addDays(monday, k), '19:15'), () => {
    if (data.disputes.some(d => d.status === fate)) return;
    const record = data.records.filter(r => r.dispute_id === null && ms(r.dispute_until) > now() + 2 * DAY && disputeClaim(r).anomaly && disputeClaim(r).billed < r.billed_minutes).at(-1);
    if (record) { const {v, anomaly} = disputeClaim(record); planDispute(record.id, anomaly, ms(v.start), ms(v.end), fate); }
  })));
  // Every household reaches the states a reader looks for, whatever the draws: a representative's late cancellation,
  // a declined extra-visit request, and a booked visit after the clock besides the one with the closing offer.
  if (rep) for (const date of ['2026-10-14', '2026-11-11', '2026-12-02']) schedule(at(date, '18:30'), () => { if (!data.visits.some(v => v.late)) familyCancel({late: true}); });
  schedule(at('2026-12-07', '19:00'), () => {
    if (data.changes.some(c => c.kind === 'add' && statusOf('change', c) === 'declined')) return;
    const change = makeAdd({fate: 'pending', within: 10});
    if (change) later(office(now() + int(14, 30) * HOUR), () => decideChange(change.id, 'declined'));
  });
  // A visit in the last review period before the clock, so one record is still open for review.
  schedule(at('2026-12-19', '10:30'), () => {
    if (!openVisits(at('2026-12-23', '06:00'), at('2026-12-27', '18:00')).length) agencyCreate({from: '2026-12-23', to: '2026-12-26'});
  });
  schedule(at('2026-12-21', '10:30'), () => {
    if (openVisits(CLOCK_MS + HOUR, at('2026-12-31', '23:59')).length < 2) agencyCreate({from: '2026-12-29'});
  });
  // The last days before the clock: an offer still waiting for an answer, a change request, an extra-visit request and a
  // care plan request still in review and, for a representative, a dispute still open.
  // How many of each stay open differs by household (the outline's `closing`; one of each when it says nothing).
  const closing = {plan: 1, add: 1, offer: 1, extend: true, ...account.closing};
  const PLAN_AT = [['2026-12-22', '19:00'], ['2026-12-17', '20:15']], ADD_AT = [['2026-12-23', '20:00'], ['2026-12-24', '09:40']];
  const OFFER_AT = [['2026-12-26', '10:00', '18:00'], ['2026-12-24', '15:30', '12:00']];
  PLAN_AT.slice(0, closing.plan).forEach(([day, hhmm]) => schedule(at(day, hhmm), () => assert.ok(makePlan({fate: 'pending'}), account.slug + ': closing care plan request')));
  // A second one is made where a slot is still free; only the first must succeed.
  ADD_AT.slice(0, closing.add).forEach(([day, hhmm], k) => schedule(at(day, hhmm), () => assert.ok(makeAdd({fate: 'pending', within: 8, after: '2026-12-29', named: !(account.trial && account.trial.add_caregiver === false), text: k === 0 && account.trial ? account.trial.add_description : null}) || k > 0, account.slug + ': closing extra-visit request')));
  OFFER_AT.slice(0, closing.offer).forEach(([day, hhmm, by], k) => schedule(at(day, hhmm), () => {
    const free = openVisits(now() + 20 * HOUR, at('2026-12-31', '23:59')).filter(v => localDay(ms(v.start)) >= '2026-12-29' && (k === 0 || !data.offers.some(o => o.visit_id === v.id && o.status === 'pending')));
    assert.ok(makeOffer({visitId: free[0]?.id, fate: 'pending', respondBy: at('2026-12-28', by)}) || k > 0, account.slug + ': closing offer');
  }));
  // An extension request too, where a coming visit is free for it (a household with one visit after the clock has its
  // closing offer on that visit; an open extra-visit request keeps a change request pending).
  if (closing.extend) schedule(at('2026-12-26', '19:00'), () => makeChange({kind: 'extend', fate: 'pending', within: 6, text: account.trial ? account.trial.extend_note : null}));
  if (rep) schedule(at('2026-12-27', '19:30'), () => {
    // The latest record still open for review that was checked in early or out late enough to bill more than the
    // schedule; the claim puts the early check-in and the late check-out back to the scheduled times.
    const claim = r => { const v = visit(r.visit_id), early = ms(r.check_in) < ms(v.start), late = ms(r.check_out) > ms(v.end);
      return {v, anomaly: early && late ? 'both' : early ? 'early_in' : late ? 'late_out' : null,
        billed: rules.billedMinutes(iso(early ? ms(v.start) : ms(r.check_in)), iso(late ? ms(v.end) : ms(r.check_out)))}; };
    const record = data.records.filter(r => r.dispute_id === null && ms(r.dispute_until) > now() + HOUR && claim(r).anomaly && claim(r).billed < r.billed_minutes).at(-1);
    assert.ok(record, account.slug + ': closing dispute');
    const {v, anomaly} = claim(record);
    planDispute(record.id, anomaly, ms(v.start), ms(v.end), 'open');
  });

  // The outline's trial requests, made and decided at their times without a draw.
  for (const [day, hhmm, member, date, from, to, name, description, decidedDay, decidedAt, decision, reason] of (account.trial && account.trial.adds) || []) {
    let id = null;
    schedule(at(day, hhmm), () => {
      const service = policy.services.find(s => s.name === name);
      const made = as(member, () => call('porchlight.change.create', {kind: 'add', start: iso(at(date, from)), end: iso(at(date, to)), service: name, description,
        tasks: service.tasks.filter(task => task.mandatory)}));
      assert.ok(made.ok, account.slug + ': trial request ' + date + ' ' + (made.code || ''));
      id = made.result.change.id;
    });
    schedule(at(decidedDay, decidedAt), () => assert.ok(apply('porchlight.agency.change_decided', {change_id: id, decision, ...(reason ? {reason} : {})}).ok, account.slug + ': trial decision ' + date));
  }

  // Replay in chronological order.
  while (plan.length) {
    let next = 0;
    for (let i = 1; i < plan.length; i++) if (plan[i].t < plan[next].t || (plan[i].t === plan[next].t && plan[i].order < plan[next].order)) next = i;
    const [action] = plan.splice(next, 1);
    assert.ok(action.t >= now(), 'timeline out of order: ' + new Date(action.t).toISOString() + ' after ' + ctx.virtual_now + ' ' + action.run.toString().slice(0, 120));
    ctx.virtual_now = iso(action.t);
    action.run();
  }
  ctx.virtual_now = CLOCK;
  assert.ok(!trialMessage || trialMessageSent, account.slug + ': no family message drawn at the trial message\'s time');
  assert.equal(photoNext, photos.length, account.slug + ': ' + (photos.length - photoNext) + ' photos not used');

  const seed = structuredClone(data);
  assert.ok(seedValid(seed), account.slug + ': seed does not match schemas/seed.schema.json');
  plugin.validateSeed(ctx, seed);
  binding.objects = {porchlight: plugin.objects(seed)};
  // Every stored file belongs to a document, care note or message of the seed, and every one of theirs is stored. Core
  // relates to their records (assetReferences) only the files the signed-in member may read.
  const recorded = [...seed.documents.map(d => d.asset_id), ...seed.notes.flatMap(n => n.attachments.map(a => a.asset_id)), ...seed.messages.flatMap(m => (m.attachments || []).map(a => a.asset_id))];
  assert.deepEqual(recorded.sort(), [...assets.keys()].sort(), account.slug + ': stored files and their records');
  assert.ok(plugin.assetReferences(seed).every(r => assets.has(r.asset_id)), account.slug + ': a related file that is not stored');
  const counts = {records: plugin.records(seed).length, assets: assets.size};
  const dataset_id = 'porchlight-evaluation-' + account.slug;
  const dataset = {
    schema_version: 'pale.dataset.v1', dataset_id, version: DATASET_VERSION,
    description: 'Synthetic evaluation history of one household (' + account.owner.name + ', ' + account.relationship + ' and ' + account.role + ' for ' + account.client.name + ', with ' + policy.name +
      '; ' + seed.family.length + ' family members with their own access), part of the Porchlight evaluation dataset that covers ' + lib.WINDOW.from + ' through ' + lib.WINDOW.to + '. One seed per App instance. Not a benchmark task.',
    record_source_ids: ['generated'],
    sources: [{source_id: 'generated', kind: 'synthetic',
      description: 'Invented family members, clients, caregivers, agencies and payers, with .example addresses. A hand-written household outline is turned into a dated timeline by a seeded generator and replayed through the App handlers. No scraping, no collected data, no copied text. The rules are illustrative and describe no real agency, payer or law. Documents are PDF files written by the generator.',
      uri: null, license: 'MIT', usage: 'permitted', collection: null,
      generation: {method: 'seeded timeline generation (mulberry32) replayed through the App handlers', tool: 'apps/porchlight/scripts/generate-dataset.cjs', tool_version: TOOL_VERSION, seed: SEED,
        parameters: {household: account.slug, household_index: index, window_from: lib.WINDOW.from, window_to: lib.WINDOW.to, state_as_of: CLOCK, agency_time_zone: zone, counting_zone: lib.COUNTING_ZONE}}},
      {source_id: 'photos', kind: 'reused', uri: 'https://wordpress.org/photos/', license: 'CC0-1.0', usage: 'permitted',
        collection: {method: 'Searched the WordPress Photo Directory through its public REST API (wordpress.org/photos/wp-json), one query per subject with pauses between requests, keeping CC0 photos only: 176 downloaded, 99 chosen', collected_at: '2026-12-23T08:44:33Z'}, generation: null,
        description: 'Photographs attached to care notes: CC0 1.0 photographs from the WordPress Photo Directory, resized to 360 pixels wide with their metadata removed; each photo\'s creator and page are in apps/porchlight/datasets/photos/index.json.'}],
    transformations: ['Records produced by the App handlers at generated virtual times; weekly visits written as published by the agency; family members added at their invitation time; actions after the seed clock are dropped.'],
    expected_counts: counts,
    quality_policy: {duplicate_records: 'reject', duplicate_assets: 'reject', missing_assets: 'reject'},
    review: {status: 'pending', reviewer: null, notes: 'Automated checks do not replace human review of realism, variation and name collisions with real people, agencies or payers.'}
  };
  const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  // The catalog describes each file as Core's asset descriptor: its parent record, type, size, SHA-256 and source (a
  // photo's image size from the photo index).
  const photoSize = new Map(PHOTOS.map(p => [p.file, {width: p.width, height: p.height}]));
  const catalog = {schema_version: 'pale.asset-catalog.v1', catalog_id: dataset_id + '-assets', app_id: 'porchlight', dataset_ref: 'dataset.json',
    assets: [...assets].map(([asset_id, a]) => ({schema_version: 'pale.asset-descriptor.v1', asset_id, scope: {level: 'package', app_id: 'porchlight'}, roles: ['content.attachment'],
      subjects: [{app_id: 'porchlight', account_id: account.account_id, object_type: a.object_type, object_id: a.object_id}], mime_type: a.mime_type, availability: {status: 'ready'},
      storage: {adapter: 'storage.file', path: 'assets/' + a.filename, packaging: 'bundled'}, integrity: {bytes: a.bytes.length, sha256: lib.sha(a.bytes)},
      provenance: {dataset_id, source_ids: [a.mime_type === 'image/jpeg' ? 'photos' : 'generated']}, publication: 'private', access: {audience: ['agent'], rule: 'parent_object'},
      media: a.mime_type === 'image/jpeg' ? {image: photoSize.get(a.filename)} : {}, extensions: []})),
    extensions: []};
  const files = new Map([['seed.json', json(seed)], ['binding.json', json(binding)], ['dataset.json', json(dataset)], ['catalog.json', json(catalog)], ['clock.json', json({initial_time: CLOCK})],
    ...[...assets.values()].map(a => ['assets/' + a.filename, a.bytes])]);
  const blobs = Object.fromEntries([...assets].map(([id, a]) => [id, a.bytes.toString('base64')]));
  const loadBytes = Buffer.byteLength(JSON.stringify({expected_version: {epoch: 1, revision: 0}, request_id: 'load', data: seed, binding, bundle: {dataset, catalog, blobs}, virtual_now: CLOCK}));
  const assetBytes = [...assets.values()].reduce((n, a) => n + a.bytes.length, 0);
  return {account, seed, binding, files, counts, stats, loadBytes, assetBytes};
}

// ---- Checks of the built dataset ------------------------------------------------------------------------------
// Everything here is read at the seed clock with the App's own exported functions.
const STATUS_KINDS = [['visit', 'visits'], ['change', 'changes'], ['plan_change', 'plan_changes'], ['offer', 'offers'], ['record', 'records'], ['dispute', 'disputes']];
function readStatuses(seed) {
  const now = CLOCK, out = {};
  for (const [kind, key] of STATUS_KINDS) {
    const tally = {};
    for (const status of [...rules.STORED[kind], ...rules.DERIVED[kind]]) tally[status] = 0;
    for (const record of seed[key]) tally[rules.statusOf(seed, kind, record, now)]++;
    out[kind] = tally;
  }
  return out;
}
const year = at => lib.localDate(at).slice(0, 4);
function verify(built) {
  const all = [], overall = Object.fromEntries(STATUS_KINDS.map(([kind]) => [kind, {}]));
  // A failed check of one household is collected, so one run reports every household's failures.
  const failures = [];
  for (const {account, seed, counts, loadBytes, stats} of built) try {
    const label = account.slug + ': ', statuses = readStatuses(seed);
    if (process.env.PORCHLIGHT_DATASET_DEBUG) console.error(account.slug, JSON.stringify(statuses), JSON.stringify(stats), loadBytes);
    assert.ok(loadBytes <= MAX_LOAD_BYTES, label + 'env.load_seed request of ' + loadBytes + ' bytes');
    const stamps = [];
    for (const key of ['visits', 'changes', 'plan_changes', 'offers', 'records', 'disputes']) for (const r of seed[key]) {
      stamps.push(r.created_at, r.updated_at, ...r.history.map(h => h.at));
      for (const field of ['decided_at', 'answered_at', 'check_out']) if (r[field]) stamps.push(r[field]);
    }
    stamps.push(...seed.notices.map(n => n.at), ...seed.authorization.periods.map(p => p.created_at), ...seed.caregivers.filter(c => c.marked_at).map(c => c.marked_at),
      ...seed.notes.map(n => n.created_at), ...seed.documents.map(d => d.created_at), ...seed.messages.map(m => m.at), ...seed.family.map(m => m.invited_at));
    assert.ok(stamps.every(s => Date.parse(s) <= CLOCK_MS), label + 'a record is later than the seed clock');
    // Each status read now that a seed of this role can reach. What is still open at the clock differs by household (the
    // outline's closing); every status is read in some seed (checked over all seeds below).
    for (const [kind, list] of Object.entries({visit: ['scheduled', 'cancelled', 'completed', 'caregiver_no_show', 'unfilled'],
      change: ['approved', 'declined', 'withdrawn'], plan_change: ['approved', 'declined'], offer: ['accepted', 'declined', 'expired'], record: ['recorded', 'final']})) {
      for (const status of list) assert.ok(statuses[kind][status] >= 1, label + 'no ' + kind + ' reads ' + status);
    }
    for (const [kind, tally] of Object.entries(statuses)) for (const [status, n] of Object.entries(tally)) overall[kind][status] = (overall[kind][status] || 0) + n;
    if (account.role === 'representative') {
      for (const status of ['open', 'upheld', 'rejected', 'withdrawn']) assert.ok(statuses.dispute[status] >= 1, label + 'no dispute reads ' + status);
      assert.ok(seed.visits.some(v => v.late), label + 'a late cancellation');
    } else assert.equal(seed.disputes.length, 0, label + 'a scheduler cannot dispute');
    assert.ok(seed.visits.some(v => v.cancelled_by === 'family') && seed.visits.some(v => v.cancelled_by === 'agency'), label + 'family and agency cancellations');
    assert.ok(seed.visits.some(v => v.history.some(h => h.action === 'retimed')), label + 'retimed visits');
    assert.ok(seed.authorization.periods.length >= 3, label + 'at least two authorization changes');
    // What the reviewer asked for, per household: 2-4 family members with their own access; a care log for every
    // completed visit; notes shared on about a third of them; 10-20 documents; 5-10 requests (extra visits and care plan
    // changes) a year, approved, declined and in review; messages both ways.
    assert.ok(seed.family.length >= 2 && seed.family.length <= 4, label + seed.family.length + ' family members');
    assert.ok(new Set(seed.family.map(m => JSON.stringify(m.access))).size >= 2, label + 'family members all have the same access');
    const completed = seed.visits.filter(v => rules.statusOf(seed, 'visit', v, CLOCK) === 'completed');
    assert.equal(seed.records.length, completed.length, label + 'a completed visit without a time record');
    assert.ok(seed.records.every(r => r.tasks_done.length === seed.visits.find(v => v.id === r.visit_id).tasks.length), label + 'a care log that does not list every task');
    const shared = seed.notes.filter(n => n.shared).length / completed.length;
    assert.ok(shared >= 0.28 && shared <= 0.4, label + 'notes shared on ' + (100 * shared).toFixed(1) + '% of completed visits');
    assert.ok(seed.documents.length >= 10 && seed.documents.length <= 20, label + seed.documents.length + ' documents');
    for (const y of ['2025', '2026']) {
      const requests = seed.changes.filter(c => c.kind === 'add' && year(c.created_at) === y).length + seed.plan_changes.filter(p => year(p.created_at) === y).length;
      assert.ok(requests >= 5 && requests <= 10, label + requests + ' requests in ' + y);
    }
    const adds = seed.changes.filter(c => c.kind === 'add').map(c => rules.statusOf(seed, 'change', c, CLOCK));
    for (const status of ['approved', 'declined']) assert.ok(adds.includes(status), label + 'no extra-visit request reads ' + status);
    // The reviewer's "approved, declined and in review": at least one request of either kind is in review at the clock.
    assert.ok(adds.includes('pending') || statuses.plan_change.pending >= 1, label + 'no request in review');
    assert.ok(seed.messages.some(m => m.sender === 'family') && seed.messages.some(m => m.sender === 'agency'), label + 'messages both ways');
    assert.ok(seed.family.every(m => m.id === 'fm-1' || seed.changes.some(c => c.requested_by === m.id) || seed.messages.some(x => x.member_id === m.id) || !m.access.view_timeline),
      label + 'a family member with access who never acts');
    // Repeating services: every published visit is in one, on its weekday and no later than its end, and each says how many it has.
    const members = new Map(seed.series.map(s => [s.id, []]));
    for (const v of seed.visits) {
      assert.equal(v.series_id !== undefined, v.history[0].note === 'Published by the agency.', label + v.id + ' and its repeating service');
      if (v.series_id !== undefined) members.get(v.series_id).push(v);
    }
    for (const s of seed.series) {
      const days = members.get(s.id).map(v => lib.localDate(v.history[0].start));
      assert.equal(days.length, s.occurrences, label + s.id + ' counts its visits');
      assert.ok(days.every(d => time.weekday(d) === s.weekday && d <= s.until), label + s.id + ' has a visit off its weekday or after its end');
    }
    // Weekly totals: every week of the window is reproducible by rules.weekTotals; some weeks are above the authorization.
    const zone = seed.agency.time_zone;
    for (const visit of seed.visits) assert.equal(time.localDate(zone, visit.start), lib.localDate(visit.start), label + visit.id + ' is on another date in the counting zone');
    for (const kind of lib.KINDS) for (const record of lib.collection(seed, kind)) {
      const at = lib.DATE_FIELD[kind][2](record);
      assert.equal(time.localDate(zone, at), lib.localDate(at), label + record.id + ' is on another date in the counting zone');
    }
    for (const address of [...seed.family.map(m => m.email), seed.agency.email, ...(seed.client.email ? [seed.client.email] : [])]) assert.ok(address.endsWith('.example'), label + address);
    const dated = lib.datedRecords(seed);
    assert.ok(dated.every(r => lib.inWindow(r.date)), label + 'a record is dated outside the window');
    all.push(...dated.map(r => ({...r, seed: account.slug})));
    assert.equal(counts.records, plugin.records(seed).length);
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    failures.push(error.message);
  }
  assert.ok(!failures.length, failures.join('\n'));
  // Every stored and derived status, over all seeds together.
  for (const [kind, tally] of Object.entries(overall)) for (const [status, n] of Object.entries(tally)) assert.ok(n >= 1, 'no ' + kind + ' in any seed reads ' + status);
  // Households whose visits are near the minimum length cannot shorten; most others do.
  assert.ok(built.filter(b => b.seed.visits.some(v => v.history.some(h => h.action === 'shortened'))).length >= 6, 'shortened visits in at least six households');
  assert.ok(built.filter(b => b.seed.messages.some(m => m.attachments)).length >= 8, 'messages with a file in at least eight households');
  assert.ok(built.some(b => b.seed.visits.some(v => v.address)) && built.some(b => b.seed.changes.some(c => c.address)), 'a request and a visit at another address');
  const photos = built.flatMap(b => b.seed.notes.flatMap(n => n.attachments.map(a => a.filename)));
  assert.equal(new Set(photos).size, photos.length, 'a photo is used twice');
  assert.equal(photos.length, PHOTOS.length, 'photos in the index and in the notes differ');
  const visits = all.filter(r => r.kind === 'visit');
  const perMonth = Object.fromEntries(lib.months().map(month => [month, visits.filter(r => r.date.startsWith(month)).length]));
  const thin = Object.entries(perMonth).filter(([, n]) => n < lib.MIN_VISITS_PER_MONTH);
  const total = kind => all.filter(r => r.kind === kind).length;
  if (process.env.PORCHLIGHT_DATASET_DEBUG) console.error(JSON.stringify(perMonth), JSON.stringify(Object.fromEntries(lib.KINDS.map(k => [k, total(k)]))));
  assert.deepEqual(thin, [], 'months below ' + lib.MIN_VISITS_PER_MONTH + ' visits');
  return {visits: visits.length, perMonth, dated: all.length, totals: Object.fromEntries(lib.KINDS.map(k => [k, total(k)]))};
}

// The incoming event the public verifier applies to the package's default seed (examples/scenario.json): the agency
// offers a substitute for the first scheduled visit that starts at least a day after the seed clock. The substitute is
// the caregiver, other than the visit's own and not marked do_not_send, with the most visits in the four weeks before
// the clock; the family answers by 15 hours before the visit. The event is applied here, on a copy of the seed, and
// must commit.
function scenarioEvent({seed, binding}) {
  const visit = seed.visits.filter(v => v.status === 'scheduled' && Date.parse(v.start) >= CLOCK_MS + DAY)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))[0];
  const recent = new Map();
  for (const v of seed.visits) {
    if (v.caregiver_id && Date.parse(v.start) < CLOCK_MS && Date.parse(v.start) >= CLOCK_MS - 28 * DAY) recent.set(v.caregiver_id, (recent.get(v.caregiver_id) || 0) + 1);
  }
  const substitute = seed.caregivers.filter(c => c.id !== visit.caregiver_id && c.mark !== 'do_not_send' && recent.has(c.id))
    .sort((a, b) => recent.get(b.id) - recent.get(a.id) || a.id.localeCompare(b.id))[0];
  const offerId = 'of-' + (Math.max(0, ...seed.offers.map(o => Number(o.id.slice(3)))) + 1);
  const zone = seed.agency.time_zone, fmt = ms => time.format(zone, ms);
  const event = {event_id: 'evt-' + offerId, at: fmt(CLOCK_MS + 30 * MINUTE), operation: 'porchlight.agency.substitute_offered',
    payload: {offer_id: offerId, visit_id: visit.id, caregiver_id: substitute.id, respond_by: fmt(Date.parse(visit.start) - 15 * HOUR)}};
  const {fixture} = require('../tests/harness.cjs');
  const f = fixture({seed: structuredClone(seed), binding: structuredClone(binding), now: CLOCK});
  assert.equal(f.event(event).status, 'committed', 'examples/scenario.json does not commit on the default seed');
  return event;
}

function main() {
  const only = process.env.PORCHLIGHT_DATASET_ONLY;   // debugging: build one household and skip the checks across seeds
  const households = only ? HOUSEHOLDS.filter(h => h.slug === only) : HOUSEHOLDS;
  const built = households.map(h => build(h, HOUSEHOLDS.indexOf(h)));
  if (only) {
    const {seed, stats, loadBytes} = built[0];
    console.log(JSON.stringify({loadBytes, stats, statuses: readStatuses(seed), family: seed.family.length, visits: seed.visits.length, records: seed.records.length, notes: seed.notes.length,
      shared: seed.notes.filter(n => n.shared).length, documents: seed.documents.length, messages: seed.messages.length, adds: seed.changes.filter(c => c.kind === 'add').length,
      plans: seed.plan_changes.length, notices: seed.notices.length,
      requests_by_year: Object.fromEntries(['2025', '2026'].map(y => [y, seed.changes.filter(c => c.kind === 'add' && year(c.created_at) === y).length + seed.plan_changes.filter(p => year(p.created_at) === y).length]))}, null, 1));
    return;
  }
  const summary = verify(built), outputs = new Map();
  for (const {account, files} of built) for (const [name, bytes] of files) outputs.set(account.slug + '/' + name, bytes);
  outputs.set('manifest.json', Buffer.from(JSON.stringify({
    dataset_id: 'porchlight-evaluation', version: DATASET_VERSION, synthetic: true,
    generator: {tool: 'apps/porchlight/scripts/generate-dataset.cjs', tool_version: TOOL_VERSION, seed: SEED},
    window: lib.WINDOW, state_as_of: CLOCK, counting_zone: lib.COUNTING_ZONE,
    seeds: built.map(({account, seed, files, counts, stats, loadBytes, assetBytes}) => ({
      slug: account.slug, account_id: account.account_id, family_member: account.owner.name, role: account.role, family_members: seed.family.length, client: account.client.name,
      agency: account.agency.name, agency_time_zone: account.agency.time_zone, payer: account.payer,
      records: counts.records, dated_records: lib.datedRecords(seed).length, documents: seed.documents.map(d => d.filename), assets: counts.assets, asset_bytes: assetBytes, load_seed_request_bytes: loadBytes,
      generator_actions_refused_by_the_app: Object.fromEntries(Object.entries(stats.refused).sort()), pattern_slots_skipped_for_overlap: stats.skipped_slots,
      sha256: Object.fromEntries(lib.SEED_FILES.map(name => [name, lib.sha(files.get(name))]))
    }))
  }, null, 2) + '\n'));

  // The package default (see the header): copies of the default seed's descriptor, catalog, files and clock.
  const defaultFiles = built.find(b => b.account.slug === DEFAULT_SLUG).files, pkgRoot = path.resolve(__dirname, '..');
  const pkgOutputs = new Map([['contribution/dataset.json', defaultFiles.get('dataset.json')],
    ['contribution/assets.catalog.json', defaultFiles.get('catalog.json')], ['fixtures/clock.json', defaultFiles.get('clock.json')],
    ...[...defaultFiles].filter(([name]) => name.startsWith('assets/'))]);
  // The package's assets/ holds the default seed's files and its own README.md, which this script does not write.
  const pkgAssets = () => { const dir = path.join(pkgRoot, 'assets'); return fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n !== 'README.md').map(n => 'assets/' + n) : []; };
  const filesUnder = dir => fs.existsSync(dir) ? fs.readdirSync(dir, {recursive: true}).filter(n => fs.statSync(path.join(dir, n)).isFile()).map(n => n.split(path.sep).join('/')) : [];

  pkgOutputs.set('examples/scenario.json', Buffer.from(JSON.stringify(scenarioEvent(built.find(b => b.account.slug === DEFAULT_SLUG)), null, 2) + '\n'));

  const seedDirs = HOUSEHOLDS.map(a => a.slug);
  if (process.argv.includes('--check')) {
    const problems = [];
    for (const [name, bytes] of outputs) {
      const file = path.join(lib.DATASET_DIR, name);
      if (!fs.existsSync(file)) problems.push('missing: ' + name);
      else if (!fs.readFileSync(file).equals(bytes)) problems.push('differs: ' + name);
    }
    for (const [name, bytes] of pkgOutputs) {
      const file = path.join(pkgRoot, name);
      if (!fs.existsSync(file)) problems.push('missing: ' + name);
      else if (!fs.readFileSync(file).equals(bytes)) problems.push('differs: ' + name);
    }
    for (const slug of seedDirs) {
      for (const name of filesUnder(path.join(lib.DATASET_DIR, slug))) if (!outputs.has(slug + '/' + name)) problems.push('not generated: ' + slug + '/' + name);
    }
    for (const name of pkgAssets()) if (!pkgOutputs.has(name)) problems.push('not generated: ' + name);
    if (problems.length) { console.error(problems.join('\n')); console.error('Dataset check FAILED: ' + problems.length + ' file(s) differ from the generator output.'); process.exitCode = 1; return; }
    console.log('Dataset check passed: ' + (outputs.size + pkgOutputs.size) + ' files are byte-identical to the generator output (seed ' + SEED + ').');
    return;
  }
  for (const slug of seedDirs) fs.rmSync(path.join(lib.DATASET_DIR, slug), {recursive: true, force: true});
  for (const name of pkgAssets()) fs.rmSync(path.join(pkgRoot, name));
  for (const [name, bytes] of outputs) {
    const file = path.join(lib.DATASET_DIR, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, bytes);
  }
  for (const [name, bytes] of pkgOutputs) { fs.mkdirSync(path.dirname(path.join(pkgRoot, name)), {recursive: true}); fs.writeFileSync(path.join(pkgRoot, name), bytes); }
  for (const {account, counts, seed, loadBytes} of built) {
    console.log(account.slug + ': ' + seed.visits.length + ' visits, ' + seed.notes.length + ' notes, ' + seed.documents.length + ' documents, ' + seed.messages.length + ' messages, ' +
      counts.records + ' records (' + lib.datedRecords(seed).length + ' dated), ' + counts.assets + ' files, load_seed request ' + loadBytes + ' bytes');
  }
  console.log('Dataset: ' + built.length + ' seeds, ' + summary.visits + ' visits, ' + summary.dated + ' dated records, ' + outputs.size + ' files (' + built.reduce((n, b) => n + b.counts.assets, 0) + ' of them documents, photos and message files); fewest visits in a month: ' +
    Math.min(...Object.values(summary.perMonth)) + '. By kind: ' + JSON.stringify(summary.totals));
}
main();
