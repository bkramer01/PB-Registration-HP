// Entry point. Usage:
//   node src/book.js             book for real, if ALLOW_REAL_BOOKING=true (otherwise a dry run)
//   node src/book.js --dry-run   log in, find the slot and open the review screen, but don't book
//   node src/book.js --date 2026-11-14   override the target date (for testing)
//   node src/book.js --time 14:00        override the start times (for testing); 14:00,15:00 tries both in order
//   node src/book.js --headed    show the browser
//   node src/book.js --latest-open       if tonight has nothing to book, use the furthest open date that does
//   node src/book.js --no-wait   don't wait for the opening time
//   node src/book.js --scheduled exit quietly unless it's near opening time (used by the cron)
//
// Credentials come from PLAN2PLAY_USERNAME / PLAN2PLAY_PASSWORD.
// Writes result.json and result.md (plus screenshots) into ./out.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { targetFor, latestOpenTarget, slotsFor, startTimesFor, timesOf, msUntilOpen, endTime, weekdayOf, inRunWindow, firstFreeTime } from './schedule.js';
import { login, findSlot, reserve, BookingLimitError } from './plan2play.js';
import { notify } from './notify.js';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

// Real bookings must be switched on explicitly, because they can carry late-cancel and no-show fees.
const dryRun = flag('--dry-run') || process.env.DRY_RUN === 'true' || process.env.ALLOW_REAL_BOOKING !== 'true';
const outDir = 'out';

async function main() {
  await mkdir(outDir, { recursive: true });
  const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url)));

  if (flag('--scheduled') && !inRunWindow(new Date(), config)) {
    console.log('Not near opening time in', config.timezone, '- this is the off-hour cron. Exiting.');
    return; // no result file, so no email
  }

  const overrideDate = opt('--date') || process.env.TARGET_DATE || '';
  let target;
  if (overrideDate) {
    const [y, m, d] = overrideDate.split('-').map(Number);
    target = { date: overrideDate, weekday: weekdayOf({ year: y, month: m, day: d }), wanted: true };
  } else {
    target = flag('--latest-open') ? latestOpenTarget(new Date(), config) : targetFor(new Date(), config);
  }
  // Up to three start times, best first. Only one is booked: the first that has a free court.
  const dayTimes = startTimesFor(target.weekday, config);
  const times = opt('--time')?.split(',').slice(0, 3) ?? (dayTimes.length ? dayTimes : timesOf(slotsFor(config)[0]));
  const slotAt = (startTime) => ({
    date: target.date,
    startTime,
    endTime: endTime(startTime, config.durationMinutes),
    preferredCourts: config.preferredCourts,
    onlyPreferred: config.onlyPreferred,
  });
  const span = (startTime) => `${startTime}-${endTime(startTime, config.durationMinutes)}`;
  const backups = times.length > 1 ? ` (backups ${times.slice(1).join(', ')})` : '';
  let label = `${target.weekday} ${target.date} ${span(times[0])}${backups}`;

  if (!target.wanted) {
    return finish({ status: 'skipped', label, message: `${target.weekday} isn't one of the booking days (${slotsFor(config).map((s) => s.day).join(', ')}).` });
  }

  const username = process.env.PLAN2PLAY_USERNAME;
  const password = process.env.PLAN2PLAY_PASSWORD;
  if (!username || !password) {
    return finish({ status: 'error', label, message: 'PLAN2PLAY_USERNAME and PLAN2PLAY_PASSWORD must be set.' });
  }

  let browser;
  try {
    browser = await chromium.launch({
      headless: !flag('--headed'),
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    });
    const page = await browser.newPage();
    await login(page, { username, password }, outDir);

    const wait = flag('--no-wait') || overrideDate ? 0 : msUntilOpen(new Date(), config);
    if (wait > 0) {
      console.log(`Logged in. Waiting ${Math.round(wait / 1000)}s for booking to open...`);
      await new Promise((r) => setTimeout(r, wait));
    }

    // Keep trying only on a real run; slots may appear a little after midnight.
    const deadline = dryRun ? 0 : Date.now() + config.retryMinutes * 60_000;
    let pick = null;
    while (!pick) {
      pick = await firstFreeTime(times, (startTime) => findSlot(page, slotAt(startTime), outDir));
      if (pick || Date.now() > deadline) break;
      await page.waitForTimeout(5_000);
    }
    if (!pick) {
      const which = times.length > 1 ? `any of ${times.join(', ')}` : 'that exact time';
      return finish({ status: 'unavailable', label, message: `No court was free for ${which} (or the date is not open yet).` });
    }

    const { found, choice } = pick;
    label = `${target.weekday} ${target.date} ${span(found.startTime)}`;
    const which = times.length > 1 ? ` at choice #${choice} of ${times.length} (${found.startTime})` : '';
    const outcome = await reserve(page, found, outDir, { submit: !dryRun });
    if (dryRun) return finish({ status: 'dry-run', label, message: `Found ${found.court}${which} and reached the review screen (${outcome.plan}). Dry run, so nothing was reserved.` });
    return finish({ status: 'booked', label, message: `Booked ${found.court}${which}.`, confirmation: outcome });
  } catch (err) {
    const status = err instanceof BookingLimitError ? 'limit-reached' : 'error';
    return finish({ status, label, message: err.message });
  } finally {
    await browser?.close();
  }
}

async function finish(result) {
  result.dryRun = dryRun;
  result.ranAt = new Date().toISOString();
  await writeFile(`${outDir}/result.json`, JSON.stringify(result, null, 2));
  const md = `**Pickleball booking: ${result.status}**\n\n${result.label}\n\n${result.message}\n`;
  await writeFile(`${outDir}/result.md`, md);
  console.log(md);
  await notify(result, md);
  if (result.status === 'error') process.exitCode = 1;
}

main();
