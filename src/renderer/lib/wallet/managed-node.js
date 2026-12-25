/**
 * Freedom spends only through the Swarm node it runs (#1571). On an external
 * node, or one Freedom found already running, no screen offers to buy,
 * extend or top up: each says this in their place. Reads stay: the node's
 * storage, its wallet and deposit figures, and publishing with the storage
 * it already has.
 */

// A fact, never where else to buy or top up (Codex round 36), as main says it.
export const MANAGED_OUTSIDE_STORAGE = "Freedom doesn't buy storage or top up a Swarm node it doesn't run.";
export const MANAGED_OUTSIDE_DEPOSIT = MANAGED_OUTSIDE_STORAGE;

/** Whether the publish setup state's node is one Freedom doesn't run. */
export function managedOutside(state) {
  const mode = state?.node?.registryMode;
  return mode === 'external' || mode === 'reused';
}
