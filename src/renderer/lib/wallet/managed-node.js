/**
 * Freedom spends only through the Swarm node it runs (#1571). On an external
 * node, or one Freedom found already running, no screen offers to buy,
 * extend or top up: each says this in their place. Reads stay: the node's
 * storage, its wallet and deposit figures, and publishing with the storage
 * it already has.
 */

export const MANAGED_OUTSIDE_STORAGE = "Freedom doesn't run this Swarm node. Buy storage for it where it runs.";
export const MANAGED_OUTSIDE_DEPOSIT = "Freedom doesn't run this Swarm node. Top up its deposit where it runs.";

/** Whether the publish setup state's node is one Freedom doesn't run. */
export function managedOutside(state) {
  const mode = state?.node?.registryMode;
  return mode === 'external' || mode === 'reused';
}
