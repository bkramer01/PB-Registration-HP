// Checks settings coming from the settings page before they are saved to config.json.

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// Returns `current` with the user's choices applied. Throws if a choice isn't valid.
// Other settings (timezone and so on) always stay as they are in `current`.
export function applySettings(current, { slots, preferredCourts, onlyPreferred }) {
  if (!Array.isArray(slots)) throw new Error('The days and times are missing.');
  const seen = new Set();
  const cleanSlots = slots.map(({ day, start, times = start ? [start] : [] }) => {
    if (!DAYS.includes(day) || seen.has(day)) throw new Error(`Bad day: ${day}`);
    if (!Array.isArray(times) || times.length < 1 || times.length > 3) throw new Error(`${day} needs one to three start times.`);
    for (const time of times) {
      if (!/^([01]\d|2[0-3]):(00|30)$/.test(time)) throw new Error(`Bad start time: ${time}`);
    }
    if (new Set(times).size !== times.length) throw new Error(`${day} has the same start time twice.`);
    seen.add(day);
    return { day, times: [...times] };
  });
  if (!Array.isArray(preferredCourts) || !preferredCourts.every((c) => /^Court \d+$/.test(c))) {
    throw new Error('Preferred courts must look like "Court 7".');
  }
  const { days, startTime, ...rest } = current; // the slots replace the older days + startTime
  return { ...rest, slots: cleanSlots, durationMinutes: 120, preferredCourts, onlyPreferred: Boolean(onlyPreferred) };
}
