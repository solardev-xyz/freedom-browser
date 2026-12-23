'use strict';

const path = require('path');
const {
  VIRTUAL_SKILLS_ROOT,
  createBuiltInSkillReadOperations,
  createBuiltInSkillReadTool,
  getBuiltInSkillResource,
  getBuiltInSkills,
  skillVirtualPath,
} = require('./builtin-skills');

describe('Freedom built-in Agent skills', () => {
  test('publishes reviewed Pi skill metadata at virtual-only locations', () => {
    expect(getBuiltInSkills()).toEqual([
      expect.objectContaining({ name: 'workspace-history', filePath: skillVirtualPath('workspace-history', 'SKILL.md'), disableModelInvocation: false }),
      expect.objectContaining({
        name: 'swarm-postage',
        filePath: skillVirtualPath('swarm-postage', 'SKILL.md'),
        baseDir: skillVirtualPath('swarm-postage', ''),
        disableModelInvocation: false,
      }),
      expect.objectContaining({
        name: 'swarm-publishing',
        filePath: skillVirtualPath('swarm-publishing', 'SKILL.md'),
        baseDir: skillVirtualPath('swarm-publishing', ''),
        disableModelInvocation: false,
      }),
      expect.objectContaining({ name: 'dweb-domains', filePath: skillVirtualPath('dweb-domains', 'SKILL.md'), disableModelInvocation: false }),
    ]);
    expect(getBuiltInSkills()[0].filePath).toContain(VIRTUAL_SKILLS_ROOT);
    expect(getBuiltInSkills()[0].filePath).not.toContain(__dirname);
  });

  test('ships the Swarm publishing procedure without granting host filesystem reads', async () => {
    const operations = createBuiltInSkillReadOperations();
    const content = await operations.readFile(skillVirtualPath('swarm-publishing', 'SKILL.md'));
    expect(content.toString('utf8')).toContain('swarm_publish');
    expect(content.toString('utf8')).toContain('workspacePath');
    expect(content.toString('utf8')).toContain('Do not read project files into the model context');
    expect(content.toString('utf8')).toContain('current contents');
    expect(content.toString('utf8')).toContain('public and unencrypted');
  });

  test('reads only exact allowlisted bundled skill files', async () => {
    const operations = createBuiltInSkillReadOperations();
    const skillPath = skillVirtualPath('swarm-postage', 'SKILL.md');

    await expect(operations.access(skillPath)).resolves.toBeUndefined();
    const content = await operations.readFile(skillPath);
    expect(content).toBeInstanceOf(Buffer);
    expect(content.toString('utf8')).toContain('# Swarm postage batches');
    // Purchases go through swarm_storage and the approvals panel; node_request
    // cannot make writes that spend from the node's wallet.
    expect(content.toString('utf8')).toContain('swarm_storage');
    expect(content.toString('utf8')).toContain('approvals panel');
    expect(content.toString('utf8')).toContain('`node_request` refuses those writes');
    // An ended purchase's outcome, and reads that show what the node has
    // now without saying which purchase paid for it (round 25 on #1571).
    expect(content.toString('utf8')).toContain('`done`, `nothing-sent` or `may-have-gone-out`');
    expect(content.toString('utf8')).toContain('`GET /stamps`, `GET /batches/<batchID>`');
    expect(content.toString('utf8')).toContain('none says which purchase paid for it');
    expect(content.toString('utf8')).not.toContain('likely');
    // A result's own transactions, and what a done top-up's flags mean, never
    // a pointer to a list read for the account now (round 27 on #1571).
    expect(content.toString('utf8')).toContain('relay that text and its `transactions`');
    expect(content.toString('utf8')).toContain('`result.pending` means its transfer still waits for a verified receipt');
    expect(content.toString('utf8')).not.toContain('Check Deposit lists top-ups and swaps');
  });

  test.each([
    ['/etc/passwd'],
    [path.resolve(VIRTUAL_SKILLS_ROOT, '..', '..', 'etc', 'passwd')],
    [skillVirtualPath('swarm-postage', '../other/SKILL.md')],
    [skillVirtualPath('unknown', 'SKILL.md')],
    [skillVirtualPath('swarm-postage', 'references/private.md')],
  ])('denies non-allowlisted path %s', (filePath) => {
    let error;
    try {
      getBuiltInSkillResource(filePath);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'FREEDOM_SKILL_PATH_DENIED',
      message: 'Freedom Agent can read only bundled skill files',
    });
  });

  test('constructs Pi read with only virtual skill operations', () => {
    const readTool = { name: 'read' };
    const sdk = { createReadTool: jest.fn(() => readTool) };

    expect(createBuiltInSkillReadTool(sdk)).toEqual({
      name: 'read',
      label: 'Load Agent skill',
      description: expect.stringContaining('Host files and unlisted paths are unavailable'),
    });
    expect(sdk.createReadTool).toHaveBeenCalledWith(
      expect.stringMatching(/freedom-agent$/),
      expect.objectContaining({
        autoResizeImages: false,
        operations: expect.objectContaining({
          access: expect.any(Function),
          readFile: expect.any(Function),
          detectImageMimeType: expect.any(Function),
        }),
      })
    );
  });
});
