/**
 * Settings → Swarm publishing status line (settings-publishing.js): only a
 * figure main asks for now is a wait for the user's payment (Codex round 17
 * on #1571).
 */

const { describePublishingStatus } = require('./settings-publishing.js');

const quote = { walletAddress: '0x' + '2'.repeat(40), sufficientFunds: false, xdaiToSendWei: '1', send: { display: '0.1' } };

describe('the Swarm publishing status line', () => {
  test('a payable figure is a wait for the payment', () => {
    expect(describePublishingStatus({ operation: { phase: 'awaiting-funds', payable: true, quote } })).toBe('Waiting for your payment to the Swarm node.');
  });

  test('a figure main does not ask for (payable false, the full quote still there) is no wait for a payment', () => {
    const line = describePublishingStatus({ readiness: { message: 'Publishing is not set up.' }, operation: { phase: 'awaiting-funds', payable: false, quote } });
    expect(line).not.toMatch(/payment/);
  });

  test('a held payment says why', () => {
    expect(describePublishingStatus({ operation: { phase: 'quoting', withheld: 'locked', notice: 'Unlock your wallet…' } })).toBe('Unlock your wallet…');
    expect(describePublishingStatus({ operation: { phase: 'quoting', withheld: 'setting-up' } })).toBe("Freedom is still setting up this node's wallet.");
  });
});
