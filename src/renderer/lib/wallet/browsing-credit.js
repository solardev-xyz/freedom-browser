/**
 * Swarm browsing credit: view helpers (#488).
 *
 * The main process reads the node's chequebook, its spend and the
 * `swap-enable` switch (src/main/swarm/browsing-credit-service.js). This pure
 * function turns that, plus the publish setup state the node card already
 * has, into what the card's Browsing Credit group shows. The switch pays
 * peers for downloads and uploads alike.
 *
 * Figures behind the copy, from Ant's mainnet measurements in
 * https://github.com/freedom-hq/ant/pull/126 (bee's oracle rate, the ledger's
 * issued PLUR over bytes moved):
 *   - downloads, fully paid: ≈ 0.59 xBZZ per GB (pooled over four paid
 *     bursts; 0.54–0.63 per run);
 *   - 6.4 Mbit/s video with the free tier carrying most of it: ≈ 0.16 xBZZ
 *     per hour, an estimate from the free tier's measured median rate (the
 *     unpaid runs' spread puts it at 0–0.37), not an hour-long measurement;
 *   - uploads: ≈ 0.22 xBZZ per GB (0.21–0.22 over a drive upload and a live
 *     publish), postage on top;
 *   - the node's default 0.001 xBZZ deposit buys ≈ 1.7 MB of paid burst.
 */

import { topUpHeld } from './swap-check.js';
import { managedOutside, MANAGED_OUTSIDE_DEPOSIT } from './managed-node.js';

// Bee's minimum payment, 90 000 accounting units at the oracle's 100 000
// PLUR each: below it the node cannot write a cheque at all.
export const EMPTY_BELOW_PLUR = 9_000_000_000n;
// Half the node's default 0.001 xBZZ deposit.
export const LOW_BELOW_PLUR = 5_000_000_000_000n;

export const COST_NOTE =
  'The credit pays peers for faster downloads and for uploads. Downloads cost about ' +
  '0.59 xBZZ per GB when every piece is paid for, or roughly 0.16 xBZZ per hour of HD ' +
  'video, since the free tier carries most of it (an estimate). Uploads cost about ' +
  '0.22 xBZZ per GB. Spending never goes past what is deposited; when it runs out, ' +
  'transfers carry on at the free tier.';

// "Top Up Credit" amounts (freedom-hq/ant#126's deposit amount). Each says
// what it buys at #126's fully paid download rate, ≈ 0.59 xBZZ per GB.
const PLUR_PER_XBZZ = 10n ** 16n;
export const DEPOSIT_PRESETS = Object.freeze([
  Object.freeze({ xbzz: '0.05', detail: '≈ 85 MB fully paid' }),
  Object.freeze({ xbzz: '0.1', detail: '≈ 170 MB fully paid' }),
  Object.freeze({ xbzz: '0.5', detail: '≈ 850 MB fully paid' }),
]);
export const DEFAULT_DEPOSIT_XBZZ = '0.1';
// The same range main accepts (publish-setup-service.js): the node's own
// default deposit up to 10 xBZZ, so a typo can't swap the node's whole xDAI.
export const MIN_DEPOSIT_PLUR = PLUR_PER_XBZZ / 1000n;
export const MAX_DEPOSIT_PLUR = 10n * PLUR_PER_XBZZ;

/**
 * An xBZZ amount the user typed, as PLUR: `{ plur }` (a decimal integer
 * string) or `{ error }`. xBZZ has 16 decimals.
 */
export function parseXbzzAmount(text) {
  const value = String(text ?? '')
    .trim()
    .replace(',', '.');
  if (!value) return { error: 'Enter an amount.' };
  const match = /^(\d{1,6})?(?:\.(\d{1,16}))?$/.exec(value);
  if (!match || (match[1] === undefined && match[2] === undefined)) {
    return { error: 'Enter an amount in xBZZ, like 0.2.' };
  }
  const plur =
    BigInt(match[1] || '0') * PLUR_PER_XBZZ + BigInt((match[2] || '').padEnd(16, '0') || '0');
  if (plur < MIN_DEPOSIT_PLUR || plur > MAX_DEPOSIT_PLUR) {
    return { error: 'Choose an amount between 0.001 and 10 xBZZ.' };
  }
  return { plur: plur.toString() };
}

/** PLUR as xBZZ, trailing zeros trimmed ("1000000000000000" → "0.1"). */
export function formatXbzz(plurValue) {
  let plur;
  try {
    plur = BigInt(plurValue);
  } catch {
    return null;
  }
  if (plur < 0n) return null;
  const fraction = (plur % PLUR_PER_XBZZ).toString().padStart(16, '0').replace(/0+$/, '');
  return fraction ? `${plur / PLUR_PER_XBZZ}.${fraction}` : `${plur / PLUR_PER_XBZZ}`;
}

const SLOW = 'downloads use the free tier and may be slow';
// `swap-enable` is node-wide: with it off, or the credit used up, the node
// writes no cheques for uploads either, and pushsync slows down once each
// peer's free allowance is used up (freedom-hq/ant#126 measured the paid
// upload reaching 99.6 % in 30 min against 98.0 % free). The copy says so.
const SWAP_OFF = `${SLOW}, and large uploads can stall`;

function toBigInt(value) {
  if (typeof value !== 'string') return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function describeToggle(credit) {
  const base = { checked: credit.swapEnable !== false, disabled: true, hint: '' };
  if (credit.toggle?.inProgress) return { ...base, hint: 'Switching…' };
  switch (credit.support) {
    case 'supported':
      return {
        ...base,
        disabled: false,
        hint:
          credit.toggle?.error ||
          'Pays for faster downloads and for uploads. One switch for the whole node, as in bee.',
      };
    case 'unsupported':
      return { ...base, checked: false, hint: 'Not supported by this node version.' };
    case 'no-settlement':
      // Ant reports the switch on an ultra-light node too (`settlement.supported`
      // false), where flipping it changes nothing.
      return {
        ...base,
        checked: false,
        hint: 'This node cannot pay peers in the mode it runs in (ultra-light).',
      };
    case 'unmanaged':
      return {
        ...base,
        checked: false,
        hint: 'Freedom does not run this node; its own configuration decides.',
      };
    default:
      return { ...base, checked: false, hint: 'Checking this node…' };
  }
}

/**
 * @param credit  browsingCredit.getState() result, or null before the first read
 * @param setupState  the publish setup state (for the deposit top-up)
 */
/**
 * Whether Freedom verified a top-up into the credit's chequebook at or after
 * the card's balance read started (`cb.readAt`; main's `payments.landed` is
 * when Freedom verified it, not when it landed): the balance may not show it.
 * Said as that, never as an order of landing and reading (Codex round 27).
 */
function verifiedSinceRead(cb, setupState) {
  const landed = setupState?.payments?.landed;
  if (!landed || !Number.isFinite(landed.at)) return false;
  const book = setupState?.account?.chequebook?.address;
  if (book && typeof cb?.address === 'string' && cb.address.toLowerCase() !== book.toLowerCase()) return false;
  return !Number.isFinite(cb?.readAt) || cb.readAt <= landed.at;
}

// Whether the deposit figures beside the credit are a fresh read of the
// credit's own chequebook: only then may they say anything of it.
function freshOwnBook(cb, setupState) {
  const book = setupState?.account?.chequebook?.address;
  if (setupState?.accountError === true || setupState?.account?.stale === true) return false;
  return typeof book === 'string' && typeof cb?.address === 'string' && book.toLowerCase() === cb.address.toLowerCase();
}

/**
 * The credit's tier and why, decided once (Codex round 27 on #1571): the
 * badge, the status line and the Nodes card all take this. `value` is
 * 'paying', 'free' or 'unknown'; `reason` names the fact it rests on. Kept
 * apart: the switch, the node's paying report, and the balance, which
 * decides only when it is current (no top-up waiting or verified since it
 * was read: an old zero can't settle the tier now).
 */
export function creditTier(credit, { level, balanceCurrent }) {
  switch (credit?.support) {
    case 'unsupported':
      return { value: 'free', reason: 'unsupported' };
    case 'no-settlement':
      return { value: 'free', reason: 'ultra-light' };
    case 'unmanaged':
      return { value: credit.paying === true ? 'paying' : credit.paying === false ? 'free' : 'unknown', reason: 'unmanaged' };
    case 'supported':
      break;
    default:
      return { value: 'unknown', reason: 'checking' };
  }
  // A switch that reads off beside a node reporting it pays: no tier.
  if (credit.swapEnable === false) return credit.paying === true ? { value: 'unknown', reason: 'inconsistent' } : { value: 'free', reason: 'switch-off' };
  const empty = level === 'empty' && balanceCurrent;
  if (credit.paying === true) return empty ? { value: 'free', reason: 'empty' } : { value: 'paying', reason: 'paying' };
  if (credit.paying === false) return { value: 'free', reason: empty ? 'empty' : 'not-paying' };
  return { value: 'unknown', reason: 'unreported' };
}

/**
 * Whether the node has a chequebook, for the card: 'reading' before the
 * credit service has read it, else its `chequebookState`, unless a fresh
 * account read (not stale, no error) says otherwise.
 */
function chequebookExists(credit, setupState) {
  const own = credit.chequebook === undefined ? 'reading' : credit.chequebookState ?? 'unknown';
  const account = setupState?.account;
  const fresh = account && setupState?.accountError !== true && account.stale !== true;
  const said = fresh ? account.chequebookState : null;
  if ((said === 'present' || said === 'absent') && own !== 'reading' && own !== said) return said;
  return own;
}

// Whether the credit's balance is from a successful read of the book there
// is now: not kept after a failed read (of it or of the book's address),
// and of the same book the fresh account shows (Codex round 29).
function balanceIsCurrent(credit, cb, setupState) {
  if (cb.stale === true || credit.chequebookState !== 'present') return false;
  const book = setupState?.account?.chequebook?.address;
  return !(typeof book === 'string' && typeof cb.address === 'string' && book.toLowerCase() !== cb.address.toLowerCase());
}

const TIER_BADGE = Object.freeze({
  paying: { text: 'Paying peers', value: 'paying' },
  free: { text: 'Free tier', value: 'free' },
});

export function describeBrowsingCredit(credit, setupState) {
  if (!credit || credit.node !== 'running') return { visible: false };

  const toggle = describeToggle(credit);
  const cb = credit.chequebook;
  const view = {
    visible: true,
    toggle,
    available: '--',
    detail: '',
    spend: '',
    tier: TIER_BADGE.free,
    level: 'none',
    status: '',
    showTopUp: false,
    costNote: COST_NOTE,
  };

  if (credit.spend) {
    view.spend = `Spent ${credit.spend.day} xBZZ in 24 h · ${credit.spend.week} xBZZ in 7 days`;
  }

  // Whether there is a book, as the credit service read it through the one
  // normalizer (`chequebookState`, chequebook-state.js); a fresh account
  // read beside it that says otherwise wins, and the credit's own figures
  // are then old (Codex round 28).
  const book = chequebookExists(credit, setupState);
  if (book === 'reading') {
    view.status = 'Reading the chequebook…';
    view.tier = null;
    return view;
  }
  // An address the node's answer didn't give in a readable form: unknown,
  // never "none" (Codex round 27).
  if (book === 'unknown') {
    view.status = "Freedom couldn't read the node's chequebook just now.";
    view.tier = null;
    return view;
  }
  if (book === 'absent') {
    // The node's word that it has none; a purchase sets one up only on a
    // node Freedom buys through.
    const buys = credit.support !== 'unmanaged' && !managedOutside(setupState);
    view.status = `Your node reports no chequebook yet, so ${SLOW}.${buys ? ' Buying storage normally sets one up.' : ''}`;
    return view;
  }
  // There is a book, and no balance of it to show: unread now, or the
  // credit's reading is of no book while the account shows one.
  if (!cb || cb.unreadBalance === true) {
    view.status = "Freedom couldn't read the credit just now.";
    view.tier = TIER_BADGE[creditTier(credit, { level: 'none', balanceCurrent: false }).value] ?? null;
    return view;
  }

  view.available = cb.available ?? '--';
  if (cb.total && cb.total !== cb.available) view.detail = `Of ${cb.total} xBZZ deposited`;
  if (cb.availableExact === false) {
    view.detail = `${view.detail ? `${view.detail} · ` : ''}an upper bound: the node could not count its cheques`;
  }

  const available = toBigInt(cb.availablePlur) ?? 0n;
  view.level = available < EMPTY_BELOW_PLUR ? 'empty' : available < LOW_BELOW_PLUR ? 'low' : 'ok';

  // Never "used up" or "low" while a top-up may still land, nor from a read
  // that started before Freedom verified one (#1571): the credit shown may
  // be out of date, and decides no tier.
  const held = view.level !== 'ok' && topUpHeld(setupState);
  const verified = view.level !== 'ok' && !held && verifiedSinceRead(cb, setupState);
  // A balance kept after a failed read, or of another book, is old: it
  // decides no tier, and is said as last known (Codex rounds 28 and 29).
  const old = !balanceIsCurrent(credit, cb, setupState);
  if (old) view.detail = `${view.detail ? `${view.detail} · ` : ''}last known`;
  const tier = creditTier(credit, { level: view.level, balanceCurrent: !held && !verified && !old });
  view.tier = TIER_BADGE[tier.value] ?? null;

  const tierText = {
    unsupported: `Paying peers is not supported by this node version, so ${SLOW}.`,
    'ultra-light': `This node cannot pay peers in the mode it runs in (ultra-light), so ${SLOW}.`,
    unmanaged: 'Whether this node pays peers is set in its own configuration.',
    inconsistent: "Freedom can't tell whether this node pays peers: its switch reads off while the node reports paying.",
    'switch-off': `Paying peers is off, so ${SWAP_OFF}.`,
    empty: `The credit is used up, so ${SWAP_OFF}.`,
    'not-paying': `The node is not paying peers yet, so ${SLOW}.`,
  };
  if (tier.reason === 'unsupported' || tier.reason === 'ultra-light') view.costNote = '';
  if (['unsupported', 'ultra-light', 'unmanaged', 'inconsistent', 'switch-off'].includes(tier.reason)) {
    view.status = tierText[tier.reason];
  } else if (tier.reason === 'checking' || tier.reason === 'unreported') {
    view.status = '';
  } else if (held || verified || (old && view.level !== 'ok')) {
    // The stale balance, then the tier as the node reports it now.
    const stale = held
      ? 'A top-up is waiting for confirmation, so the credit shown may be out of date.'
      : verified
        ? 'Freedom verified a top-up, so the credit shown may be out of date.'
        : 'The credit shown was read earlier, so it may be out of date.';
    view.status = tier.value === 'free' ? `${stale} ${tierText['not-paying']}` : stale;
  } else if (tier.reason === 'empty') {
    view.status = tierText.empty;
  } else if (tier.value === 'free') {
    view.status = tierText['not-paying'];
  } else if (view.level === 'low') {
    // Paying now; the tier the badge doesn't show yet is said as the future.
    view.status = 'The credit is low. When it runs out, downloads and uploads go back to the free tier.';
  }

  const deposit = setupState?.account?.chequebook;
  const canTopUp = Boolean(deposit) && deposit.managed !== false && Boolean(setupState?.canBuy);
  if (credit.depositAmount) {
    // freedom-hq/ant#126: deposit any amount, whatever the on-chain balance
    // or the node's target, so a top-up is always on offer.
    view.showTopUp = canTopUp;
  } else if (view.level !== 'ok') {
    if (canTopUp && deposit.needsTopUp) {
      view.showTopUp = true;
    } else if (deposit && deposit.needsTopUp === false && deposit.managed !== false && freshOwnBook(cb, setupState)) {
      // An older node's deposit route tops up only to its target: on a fresh
      // read of this credit's own chequebook at its target, nothing to top
      // up. Why the credit is low beside it is nothing that read says.
      view.status = `${view.status ? `${view.status} ` : ''}Your node reports the deposit at its target, so there is nothing to top up now.`;
    }
  }
  // Freedom tops up only the node it runs (#1571): where the credit is low
  // and a top-up would come up, that fact in its place; never where else to
  // do it, and nothing at full credit (Codex round 36).
  if (managedOutside(setupState)) {
    if (view.level !== 'ok') view.status = `${view.status ? `${view.status} ` : ''}${MANAGED_OUTSIDE_DEPOSIT}`;
    view.showTopUp = false;
  }
  // A swap or a top-up that may still land: the card's Top Up opens the
  // deposit screen, which lists them and asks the user to say they checked
  // before another goes (#1571).

  return view;
}
