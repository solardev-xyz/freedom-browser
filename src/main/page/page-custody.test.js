jest.mock('electron', () => ({ webContents: { fromId: (id) => mockGuests.get(id) ?? null } }));

const mockGuests = new Map();
const { setAgentPageCustody, setPageCustodyUndecided } = require('../wallet/agent-tab-custody');
const { guestInCustody } = require('./page-custody');

describe('guestInCustody: no standing rule answers for the tab', () => {
  const guest = { id: 7, isDestroyed: () => false };

  beforeEach(() => {
    mockGuests.clear();
    mockGuests.set(7, guest);
    setAgentPageCustody(guest, false);
  });

  test('a tab the Agent holds, until it lets go', () => {
    expect(guestInCustody(7)).toBe(false);
    setAgentPageCustody(guest, true);
    expect(guestInCustody(7)).toBe(true);
    setAgentPageCustody(guest, false);
    expect(guestInCustody(7)).toBe(false);
  });

  test('a tab the Agent may be opening, until that is decided either way (#1044)', () => {
    setPageCustodyUndecided(guest, true);
    expect(guestInCustody(7)).toBe(true);
    setPageCustodyUndecided(guest, false);
    expect(guestInCustody(7)).toBe(false);
    setPageCustodyUndecided(guest, true);
    setAgentPageCustody(guest, true);
    expect(guestInCustody(7)).toBe(true);
    setAgentPageCustody(guest, false);
    expect(guestInCustody(7)).toBe(false);
  });

  test('not one that is gone', () => {
    mockGuests.clear();
    expect(guestInCustody(7)).toBe(false);
  });
});
