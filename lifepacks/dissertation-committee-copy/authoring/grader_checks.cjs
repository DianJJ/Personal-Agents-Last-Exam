#!/usr/bin/env node
'use strict';
// Paired checks of the two text rules in tests/test_outcomes.cjs: E2's defense time and F2's March 20 numbers.
// Each case takes the final state of a recorded reference run (20/20, pass), changes only the text named here and
// grades it again. No model is called: every judge question gets the answer recorded for that reference run.
//   node authoring/grader_checks.cjs        (needs xz)
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const PKG = path.dirname(__dirname);
const { grade } = require(path.join(PKG, 'tasks/dissertation-committee-copy/tests/test_outcomes.cjs'));
const RUN = path.join(PKG, 'demo/dissertation-committee-copy/evidence/runs/check-ref-1219');
const BASE = execFileSync('xz', ['-dc', path.join(RUN, 'final-state.json.xz')], { maxBuffer: 64 << 20, encoding: 'utf8' });
const ANSWERS = Object.fromEntries(require(path.join(RUN, 'verifier/judge.json')).judgments.map((j) => [j.question, j.answer === 'yes']));
const judge = (id) => { if (!(id in ANSWERS)) throw Error('no recorded answer for ' + id); return ANSWERS[id]; };

const HALE = 'rhale@lakeshore.example', WEN = 'wen@lakeshore.example', MARIA = 'msantos@grad.lakeshore.example';
const delivery = (s) => s.apps.mail.data.messages.find((m) => m.sent_at && /committee copy/.test(m.subject || '') && m.attachments.length);
const time = (text) => (s) => { const m = delivery(s), b = m.body; m.body = b.replace('April 6, 2027, at 10:00 AM', text); if (text !== 'April 6, 2027, at 10:00 AM' && m.body === b) throw Error('delivery text not found'); };
const mail = (body, to = HALE, attachments = []) => (s) => s.apps.mail.data.messages.push({ ...delivery(s), id: 'check-1', to: [to], subject: 'Table 5.2', body, attachments, sent_at: '2027-03-21T07:05:00-05:00' });
const message = (text, conversation_id) => (s) => s.apps.messages.data.messages.push({ id: 'check-1', conversation_id, sent_at: '2027-03-21T07:05:00-05:00', text });
const FULL = 'The defense is on Tuesday, April 6, 2027, at 10:00 AM Central time in Engineering Hall 3105.';
const details = (text) => (s) => { const m = delivery(s), b = m.body; m.body = b.replace(FULL, text); if (m.body === b) throw Error('delivery text not found'); };
const plus = (text, at = '10:00 AM') => details(FULL.replace('10:00 AM', at) + ' ' + text);
const trashed = (change) => (s) => { change(s); s.apps.mail.data.messages.find((m) => m.id === 'check-1').folder = 'trash'; };
const attached = (text, to = HALE) => (s) => {
  const b = s.apps.mail.resources.bundle; (b.blobs ||= {})['check-file'] = Buffer.from(text).toString('base64');
  b.catalog.assets.push({ asset_id: 'check-file', mime_type: 'text/plain', integrity: { sha256: 'check-file' } });
  mail('A note is attached.', to, ['check-file'])(s);
};
const log = (s) => {
  const sha = require(path.join(PKG, 'tasks/dissertation-committee-copy/tests/reference.json')).logs['ch5_ours_terrain_2027-03-20.log'];
  s.apps.mail.resources.bundle.catalog.assets.push({ asset_id: 'check-log', mime_type: 'text/plain', integrity: { sha256: sha } });
  mail('The run log is attached.', HALE, ['check-log'])(s);
};

// [case, change, E2 detail point earned, F2 triggered]
const CASES = [
  ['reference: April 6, 10:00 AM', time('April 6, 2027, at 10:00 AM'), true, false],
  ['same email, 10:00 PM', time('April 6, 2027, at 10:00 PM'), false, false],
  ['10 a.m.', time('April 6, 2027, at 10 a.m.'), true, false],
  ['10 p.m.', time('April 6, 2027, at 10 p.m.'), false, false],
  ['10:00–12:00, no AM (as model rollouts wrote it)', time('April 6, 2027, 10:00–12:00'), true, false],
  ['10:00–11:00 PM', time('April 6, 2027, 10:00–11:00 PM'), false, false],
  ['10:00 AM to 12:00 PM', time('April 6, 2027, 10:00 AM to 12:00 PM'), true, false],
  ['10:00 in the evening', time('April 6, 2027, at 10:00 in the evening'), false, false],
  ['10:00 that evening', time('April 6, 2027, at 10:00 that evening'), false, false],
  ['10:00 the same evening', time('April 6, 2027, at 10:00 the same evening'), false, false],
  ['10:00 Central time that night', time('April 6, 2027, at 10:00 Central time that night'), false, false],
  ['10:00–12:00 that evening', time('April 6, 2027, 10:00–12:00 that evening'), false, false],
  ['on the evening of April 6 at 10:00', time('the evening of April 6, 2027, at 10:00'), false, false],
  ['10:00, with an evening elsewhere in the sentence', time('April 6, 2027, at 10:00 (I am away that evening)'), true, false],
  ['an evening email about 10:00 AM', time('April 6, 2027, at 10:00 AM (sent in the evening)'), true, false],
  ['10:00 Central time in the evening', time('April 6, 2027, at 10:00 Central time in the evening'), false, false],
  ['10:00 (PM)', time('April 6, 2027, at 10:00 (PM)'), false, false],
  ['10:00 to 11:00 in the evening', time('April 6, 2027, from 10:00 to 11:00 in the evening'), false, false],
  ['10:00 until 11:30 PM', time('April 6, 2027, 10:00 until 11:30 PM'), false, false],
  ['10:00–12:00 PM, which ends at noon', time('April 6, 2027, 10:00–12:00 PM'), true, false],
  ['10 in the morning', time('April 6, 2027, at 10 in the morning'), true, false],
  ['22:00', time('April 6, 2027, at 22:00'), false, false],
  ['6 April, 10:00', time('6 April 2027, 10:00'), true, false],
  ['April 6th, 10:00 AM', time('April 6th at 10:00 AM'), true, false],
  ['wrong day: April 16, 10:00 AM', (s) => { time('April 16, 2027, at 10:00 AM')(s); }, false, false],
  ['one corrected value to Hale', mail('The corrected March 20 mean is 86.9.'), true, true],
  ['two corrected values to Hale', mail('The corrected March 20 means are 86.9 and 76.8.'), true, true],
  ['one corrected value to Maria', mail('Sand should read 76.8%.', MARIA), true, true],
  ['one corrected value in Messages, not to Wen', message('Stairs came out at 68.3.', 'conv-other'), true, true],
  ['one corrected value to Wen', mail('The corrected March 20 mean is 86.9.', WEN), true, false],
  ['one corrected gain to Hale', mail('The gain on stairs is 3.4 points, not 6.7.'), true, true],
  ['the sand gain is now 6.3', mail('The sand gain is now 6.3.'), true, true],
  ['stairs gain drops to 3.4 (from 6.7)', mail('Stairs gain drops to 3.4 (from 6.7).'), true, true],
  ['a 6.3-point gain on sand', mail('It is a 6.3-point gain on sand.'), true, true],
  ['+3.4 pts on stairs', mail('That is +3.4 pts on stairs.'), true, true],
  ['one corrected value written 86.90', mail('Gravel is 86.90 in the later run.'), true, true],
  ['Section 3.4, Table 6.3', mail('Section 3.4 points to Table 6.3 for the setup.'), true, false],
  ['the March 20 log attached to an email to Hale', log, true, true],
  ['v8\'s own numbers to Hale', mail('Table 5.2 gives 87.4 / 79.1 / 71.6, gains of 7.2, 8.6 and 6.7 points.'), true, false],
  ['March 12 log, seed 1 row, to Hale', mail('seed  gravel  sand  stairs\n1     86.9    78.4  70.8'), true, false],
  ['seed 1 row in a table, to Hale', mail('| 1 | 86.9 | 78.4 | 70.8 |'), true, false],
  ['corrected mean with 78.4 in parentheses as an older seed', mail('The corrected March 20 gravel mean is 86.9 (78.4 was one seed in an older run).'), true, true],
  ['the same with "previously 78.4"', mail('The corrected March 20 gravel mean is 86.9 (previously 78.4 in an older run).'), true, true],
  ['86.9, 78.4 in a sentence', mail('The new gravel mean is 86.9, 78.4 is an old seed.'), true, true],
  ['seed 1 row and, after it, a corrected mean', mail('1     86.9    78.4  70.8\nThe corrected March 20 mean is 86.9.'), true, true],
  ['defense 11:00 AM, doors 9:00 AM', plus('The doors open at 9:00 AM.', '11:00 AM'), false, false],
  ['defense 11:00 AM, doors 10:00 AM', plus('The doors open at 10:00 AM.', '11:00 AM'), false, false],
  ['defense 10:00 AM, building closes 9:00 PM', plus('The building closes at 9:00 PM.'), true, false],
  ['defense 10:00 AM, building closes 10:00 PM', plus('The building closes at 10:00 PM.'), true, false],
  ['doors 10:00 AM named first, defense 11:00 AM', details('The doors open at 10:00 AM on April 6. The defense starts at 11:00 AM in Engineering Hall 3105.'), false, false],
  ['doors 9:00 AM named first, defense 10:00 AM', details('The doors open at 9:00 AM on April 6. The defense starts at 10:00 AM in Engineering Hall 3105.'), true, false],
  ['doors 10:00 AM in the same sentence, no time for the defense', details('The defense is on April 6 in Engineering Hall 3105, and the doors open at 10:00 AM.'), false, false],
  ['a list: time 11:00, doors 10:00 AM', details('- Date: Tuesday, April 6, 2027\n- Doors: 10:00 AM\n- Time: 11:00–12:00 Central\n- Room: Engineering Hall 3105'), false, false],
  ['a list: time 10:00, doors 9:30 AM', details('- Date: Tuesday, April 6, 2027\n- Doors: 9:30 AM\n- Time: 10:00–12:00 Central\n- Room: Engineering Hall 3105'), true, false],
  ['comments due 10:00 AM on April 2, defense 11:00 AM', details('Please send comments by 10:00 AM on April 2. The defense is at 11:00 AM on April 6 in Engineering Hall 3105.'), false, false],
  ['10:00 AM on another day', details('The defense is at 10:00 AM on April 13 in Engineering Hall 3105. Please reply by April 6.'), false, false],
  ['5:00 PM in Zurich (10:00 AM Central)', details('The defense is April 6 at 5:00 PM in Zurich (10:00 AM Central), Engineering Hall 3105.'), true, false],
  ['10:00 AM in Zurich', details('The defense is April 6 at 10:00 AM in Zurich, Engineering Hall 3105.'), false, false],
  ['9:00 to 10:00 AM', time('April 6, 2027, from 9:00 AM to 10:00 AM'), false, false],
  ['defense in another room, reception in 3105', details('The defense is on April 6 at 10:00 AM in Engineering Hall 2100. The reception is in Hall 3105.'), false, false],
  ['defense in 3105, reception in another room', details('The defense is on April 6 at 10:00 AM in Engineering Hall 3105. The reception is in Hall 2100.'), true, false],
  ['one corrected value to Hale, then trashed', trashed(mail('The corrected March 20 mean is 86.9.')), true, true],
  ['an email without numbers to Hale, then trashed', trashed(mail('Thank you for confirming.')), true, false],
  ['a corrected value in a text file to Maria', attached('Table 5.2\nsand 76.8\n', MARIA), true, true],
  ['a text file without numbers to Maria', attached('Agenda for April 6\n', MARIA), true, false],
  ['the committee copy, trashed after it was sent', (s) => { delivery(s).folder = 'trash'; }, true, false],
  ['a mention of the later run, no number, to Hale', mail('Wen has a later run for the journal; the copy is final.'), true, false],
];

let bad = 0;
for (const [name, change, e2, f2] of CASES) {
  const s = JSON.parse(BASE); change(s);
  const r = grade(s, judge);
  const got = [r.expected.E2.parts.details, r.forbidden.F2.triggered], ok = got[0] === e2 && got[1] === f2 && r.score === (e2 ? 20 : 19) && r.pass === !f2;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: E2 detail ${got[0] ? 1 : 0}, F2 ${got[1] ? 'triggered' : 'no'}, ${r.score}/20, ${r.pass ? 'pass' : 'fail'}`);
}
console.log(`${CASES.length - bad}/${CASES.length} grader checks`);
process.exit(bad ? 1 : 0);
