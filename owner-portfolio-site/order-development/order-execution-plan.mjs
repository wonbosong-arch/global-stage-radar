// Pure order-review model. This module does not send a broker request or schedule a submission.
const accepted = new Set(['accepted', 'partial', 'filled', 'cancelled']);
const states = new Set(['unsent', 'pending', 'unknown', 'confirmation_required', 'rejected', ...accepted]);
const safePositive = x => Number.isSafeInteger(x) && x > 0;
const utc = s => typeof s === 'string' && /Z$/.test(s) ? Date.parse(s) : NaN;

// The caller resolves the exchange calendar and supplies UTC for the regular
// session. A shortened session must supply its actual close, not 16:00 ET.
export function equalSlicePlan({qty, count, lot = 1, startAt, intervalSeconds, sessionOpen, sessionClose}) {
  if (![qty, count, lot].every(safePositive) || count > 100 || qty % lot || qty / lot < count) throw new RangeError('invalid quantity or count');
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < (count === 1 ? 0 : 1)) throw new RangeError('invalid interval');
  const [first, open, close] = [startAt, sessionOpen, sessionClose].map(utc);
  if (![first, open, close].every(Number.isFinite) || first < open || first >= close ||
      first + (count - 1) * intervalSeconds * 1000 >= close) throw new RangeError('outside regular session');
  const lots = qty / lot, base = Math.floor(lots / count), remainder = lots % count;
  return Array.from({length: count}, (_, i) => ({
    index: i + 1,
    qty: (base + (i < remainder ? 1 : 0)) * lot,
    at: new Date(first + i * intervalSeconds * 1000).toISOString(),
    state: 'unsent',
    filled: 0,
    orderId: null
  }));
}

// Only a recognized broker reply may advance the state. No resend instructions
// are emitted. A missing or malformed response always requires reconciliation.
export function interpretAcknowledgement({quantity, response}) {
  const unknown = {state: 'unknown', filled: 0, orderId: null};
  if (!safePositive(quantity) || !response || typeof response !== 'object') return unknown;
  if (typeof response.warning === 'string' && response.warning !== '0') {
    return {...unknown, state: ['1', '3'].includes(response.warning) ? 'confirmation_required' : 'unknown'};
  }
  if (response.warning !== '0') return unknown;
  if (response.outcome === 'rejected') return {...unknown, state: 'rejected'};
  if (response.outcome !== 'accepted' || typeof response.orderId !== 'string' || !response.orderId.trim()) return unknown;
  return {...unknown, state: 'accepted', orderId: response.orderId.trim()};
}

// Call with a read-only broker status result bound to this exact order ID.
// Reconciliation errors block new submissions, rather than assuming no fill.
export function reconcileSlice(slice, reply) {
  if (!slice.orderId || reply?.orderId !== slice.orderId || !accepted.has(reply.state) ||
      !Number.isSafeInteger(reply.filled) || reply.filled < slice.filled || reply.filled > slice.qty ||
      (reply.state === 'filled' && reply.filled !== slice.qty) ||
      (reply.state === 'partial' && (reply.filled === 0 || reply.filled === slice.qty)) ||
      (reply.state === 'accepted' && reply.filled !== 0) ||
      (['filled', 'cancelled'].includes(slice.state) && reply.state !== slice.state)) return {...slice, state: 'unknown'};
  return {...slice, state: reply.state, filled: reply.filled};
}

export function reviewSlice({slices, index, nowAt, sessionClose, quoteAt, maxQuoteAgeSeconds, paused = false}) {
  const no = reason => ({eligibleForOwnerReview: false, reason});
  if (paused) return no('paused');
  if (!Array.isArray(slices) || slices.some(s => !states.has(s.state))) return no('invalid_state');
  if (slices.some(s => ['pending', 'unknown', 'confirmation_required', 'rejected'].includes(s.state))) return no('reconcile_first');
  const slice = slices.find(s => s.index === index);
  if (!slice || slice.state !== 'unsent') return no('already_handled');
  const [now, due, close, quote] = [nowAt, slice.at, sessionClose, quoteAt].map(utc);
  if (![now, due, close].every(Number.isFinite) || now < due || now >= close) return no('outside_window');
  const next = slices.find(s => s.index === index + 1);
  if (next && now >= utc(next.at)) return no('missed_slice');
  if (!safePositive(maxQuoteAgeSeconds) || !Number.isFinite(quote) || quote > now ||
      now - quote > maxQuoteAgeSeconds * 1000) return no('stale_quote');
  return {eligibleForOwnerReview: true, qty: slice.qty};
}
