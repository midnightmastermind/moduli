// The early load pass (state/bindSocketToStore runLoadSweep) drops the writes of an operation that looked up a row not
// loaded yet; it runs again once everything has arrived. Its NEW rows then never exist — so an operation that wrote
// into one of them in the same pass must be dropped too, or its writes reach the server naming a parent nobody made.
// (2026-12-17: Build Schedule's day column was dropped; Place Weekday Tasks' copies into its Todo were sent.)

/** The ids an effect mints. */
function mintedBy(effect) {
  if (!effect || typeof effect !== "object") return [];
  if (effect._effect === "CREATE_ITEM") {
    const out = [effect.instance?.id];
    if (!effect.templateExists) out.push(effect.template?.id);
    return out.filter(Boolean);
  }
  if (effect._effect === "CREATE_FOLDER") return [effect.folderId].filter(Boolean);
  return [];
}

/**
 * The effects to keep from an early pass. `misses` (op ids) is EXTENDED with every operation whose effects name a row
 * a dropped operation minted, transitively, so the caller re-runs those too. Returns `effects` itself when nothing
 * was missed.
 */
export function keepEarlyEffects(effects, misses) {
  if (!misses?.size) return effects;
  const text = new Map(); // effect -> its JSON, built once
  const json = (e) => { if (!text.has(e)) { try { text.set(e, JSON.stringify(e)); } catch { text.set(e, ""); } } return text.get(e); };
  for (;;) {
    const dropped = new Set();
    for (const e of effects) if (misses.has(e?._sourceOpId)) for (const id of mintedBy(e)) dropped.add(id);
    let grew = false;
    if (dropped.size) {
      for (const e of effects) {
        const op = e?._sourceOpId;
        if (!op || misses.has(op)) continue;
        const s = json(e);
        for (const id of dropped) if (s.includes(id)) { misses.add(op); grew = true; break; }
      }
    }
    if (!grew) break;
  }
  return effects.filter((e) => !misses.has(e?._sourceOpId));
}
