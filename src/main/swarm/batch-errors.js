/**
 * Whether a Swarm write failed for want of a postage batch with room: the
 * core's `no-usable-stamps` (the provider's 4900 reason) or the agent's
 * `POSTAGE_UNAVAILABLE` / `POSTAGE_CAPACITY_INSUFFICIENT`. freedom://publish
 * reads it to send the user to the publish setup instead of a dead end
 * (publish-service.js). Its own module so the services' tests, which mock
 * their collaborators wholesale, still get the real one.
 */

function isNoUsableBatchError(err) {
  return ['no-usable-stamps', 'POSTAGE_UNAVAILABLE', 'POSTAGE_SELECTION_UNUSABLE', 'POSTAGE_CAPACITY_INSUFFICIENT'].includes(err?.code);
}

module.exports = { isNoUsableBatchError };
