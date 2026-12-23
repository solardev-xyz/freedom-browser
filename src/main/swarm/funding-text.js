'use strict';

/**
 * Whether a node's own words (an error message, a price read's field) could
 * tell the user to pay: a wallet address, a figure of xDAI, or an
 * instruction to send, fund or top up with xDAI. Only a price Freedom has
 * checked (its payer the profile's own key) may say what to send (#1571),
 * so such text is shown in Freedom's own words instead. Known node messages
 * that name xDAI figures but no payment to make are kept as they are.
 */

const ADDRESS = /\b0x[0-9a-fA-F]{40}\b/;
// A figure of xDAI: "0.45 xDAI", "1 xDAI".
const AMOUNT_XDAI = /\d[\d.,]*\s*x\s*dai\b/i;
const SHORTAGE = /\b(?:more|not\s+enough|insufficient)\s+x\s*dai\b/i;
const INSTRUCTION = /\b(?:send|transfer|deposit|add|top\s*up|fund|pay|move)\b[^\n]{0,80}?\bx\s*dai\b/i;

// Ant's swap-cap refusal, word for word but for its figures: a price that
// moved, nothing sent, and no payment asked for.
const SAFE = [
  /^the cost of the xBZZ swap changed since your quote \(the xBZZ price moved, or there is more xBZZ to buy\): the swap now needs \d+(?:\.\d+)? xDAI, more than the \d+(?:\.\d+)? xDAI you approved; nothing was sent, get a new quote and try again$/,
];

function carriesPaymentDirections(text) {
  if (typeof text !== 'string' || !text) return false;
  if (SAFE.some((pattern) => pattern.test(text.trim()))) return false;
  return ADDRESS.test(text) || AMOUNT_XDAI.test(text) || SHORTAGE.test(text) || INSTRUCTION.test(text);
}

module.exports = { carriesPaymentDirections };
