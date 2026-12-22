# Hands-On RC Test Playbook

Use this playbook when asked to test a release candidate by hand: install the
published build in a real desktop, click and type like a user, check every
changelog entry, and report what works and what doesn't.

It adds to two other checks and replaces neither:

| Check                                           | Who runs it                  | What it answers                                   |
| ----------------------------------------------- | ---------------------------- | ------------------------------------------------- |
| Smoke jobs in `release.yml`                     | CI, on every tag             | Does each artifact launch and do its nodes start? |
| Real-conditions E2E (`scripts/nightly-vm-e2e/`) | Timer on the VM host         | Do the packaged specs pass on clean desktops?     |
| **Hands-on RC test** (here)                     | An agent or person, per `rc` | Does each changelog entry work for a user?        |

It covers Linux and Windows. macOS stays a manual check on a Mac
(`release-process.md` §6).

## Rules

- **Real input only.** Every result comes from mouse and keyboard events sent
  to the VM's screen. No Playwright, no test mode, no injected scripts in the
  app. SSH is for setup, logs and file permissions.
- **The published artifact only**, downloaded from the GitHub Release. Never a
  local build.
- **Spend only what a required funded test needs** (§ Funded tests). In every
  other test, use throwaway wallets with no funds: open purchase, payment,
  Radicle write and publish prompts, then reject them.
- **Never touch the golden images** or the `freedom-e2e-*` VMs. Work on overlays
  under your own names.
- **Suggest issues, don't file them** until the user has picked which ones.
- **Record what you saw.** "Not tested" and "inconclusive" are valid results. A
  screenshot proves a pass or a failure; reading the code doesn't.

## 1. Prepare

1. Read the candidate's changelog at its tag
   (`git show v<version>-rc.N:CHANGELOG.md`) and list every entry. Mark each one
   as testable by clicking, or say why not: needs a device, an account or macOS,
   or can't be seen from outside. Mark the entries that need funds: they make the
   funded tests required.
2. Check the result of the real-conditions E2E run for the tag. A failure there
   is the first thing to reproduce by hand.
3. Download the `.deb`, the AppImage and the Windows installer. Check their
   SHA-512 against the release's `latest*.yml` (`release-process.md` §6).
   Download the previous final's `.deb` and installer too, for step 4.
4. Create one scratch directory for downloads, screenshots, logs and scripts, so
   cleanup is a single delete.

## 2. Start the VMs

The VM host has golden images for Ubuntu and Windows 11
(`scripts/nightly-vm-e2e/README.md`). For each VM:

1. Create an overlay with `qemu-img create -f qcow2 -F qcow2 -b <golden.qcow2>`.
   For Windows, also copy `golden_VARS.fd`.
2. Take the `freedom-e2e-*` domain's XML and change its name, disk paths and MAC
   address. Remove the UUID. Then `virsh define` and `virsh start`.
3. Keep a second Linux VM for the previous final and for first-launch runs.

Input and screenshots go through the hypervisor:

- **Mouse and keys:** QMP `input-send-event`, sent with
  `virsh qemu-monitor-command`. Absolute mouse axes run from 0 to 32767.
- **Screenshots:** `virsh screenshot`. Take one before and after each action and
  read the click position from it.

Serve a small local test site on the host and tunnel it into the guests with
`ssh -R 8000:127.0.0.1:8000`, so pages load as `http://localhost:8000`. Give it
one page per feature with a button per call: `window.ethereum`, `window.swarm`,
`window.radicle`, cookies, screen sharing, media links and Markdown. Use a second
port on `127.0.0.1` as the third-party site. A stand-in Ollama server on port
11434 covers the Agent model menu and a basic chat.

### Traps

- The Windows clock can be an hour off. Swarm then stays at 0 peers. Fix the
  clock before calling that a bug.
- The Ubuntu image has no default keyring, like a desktop with automatic login.
  That is a real user situation, so test the first launch before creating one.
- `pkill -f` matches your own shell. Use `pkill -x freedom`.
- F5 doesn't reload. Use `Ctrl+R`, or a page may look unchanged for the wrong
  reason.
- A first launch happens once per profile. To repeat it, clear the profile **and**
  the keyring, or start from a new overlay.

## 3. Test

Work in this order, on both systems:

1. **First launch** on a clean system, including every system prompt (keyring,
   firewall, SmartScreen). Try accepting **and** cancelling each one.
2. **Changelog**, entry by entry, starting with what the release leads with. Try
   the obvious misuse too: empty input, a wrong password, a limit exceeded, the
   prompt cancelled.
3. **Combinations** the changelog doesn't mention: features used together (Tor on
   while a Swarm page loads), private windows, two tabs of one site, a restart
   with the vault locked.
4. **A glance at everything on screen.** Cut-off buttons, wrong status labels and
   unclear errors count as findings. Keep DevTools open on a few pages, since
   console errors show failures the page hides.
5. **The other formats:** start the AppImage once, and upgrade the previous final
   to the candidate.

An entry tested on one system isn't tested on the other. Record which.

### Funded tests

**Required when the changelog touches a feature that moves money or needs
storage that was paid for:**

- buying or extending Swarm storage, Keep Longer, credit top-ups, site-funded
  storage
- publishing, feeds and anything else that writes with a storage batch
- sending from the wallet, dApp transactions, Safe transactions, swaps
- x402 payments
- `.eth` registration and renewal

Opening the prompt and rejecting it doesn't cover these entries. Without funds,
list them as "not tested" at the top of the report, not as passed.

1. Plan the smallest purchase that exercises each feature: the smallest custom
   storage size for a day or two, not a plan, and the lowest top-up. Work out
   the cost from the prices the app shows. Ask the user for that amount early,
   naming the network, the token and the address.
2. Keep the money in one dedicated test wallet, outside the VMs. Send each
   throwaway app wallet only what its next test needs. Never import the test
   wallet's key into a VM, print it or commit it.
3. Before confirming in the app, note the quoted price and the balance. Compare
   both with what the chain shows afterwards.
4. Test the refusals too: too little balance, a rejected prompt, a connection
   lost during the purchase.
5. Publish only harmless test content. It is public and can't be recalled.
6. Send what is left back to the test wallet before deleting a VM. List the
   transactions and the total spent in the report.

## 4. Confirm each finding

1. Repeat it. For a freeze, a crash or anything about timing, use at least 3 runs
   from a clean state.
2. Isolate it by changing one thing at a time, then changing it back.
3. Try the same steps on the previous final. A regression weighs more than an old
   bug.
4. Look for the cause in the code and the logs. Write "likely" unless you proved
   it.
5. Rule out the test setup: clock, network, tunnel, a mis-click.

Rate each finding:

| Rating  | Meaning                                                           |
| ------- | ----------------------------------------------------------------- |
| Blocker | Don't release: data loss, security hole, or Freedom can't be used |
| High    | A main feature fails for many users                               |
| Medium  | A feature fails or misleads, and there is a way around it         |
| Low     | Cosmetic, or a rare edge case                                     |

## 5. Report

Send one PDF with, in this order:

1. **Result:** ready to release or not, per system, in one or two sentences.
2. **Findings**, worst first. Each has a rating, the system, whether it is a
   regression, the steps, the likely cause and a screenshot.
3. **Changelog entries that work:** entry, system tested, what was seen.
4. **Not tested**, and why.
5. **Also worth knowing:** open security updates, known issues met on the way,
   problems in the test setup.

Show the user the worst findings with their screenshots, and list the suggested
issues with their ratings.

## 6. File issues

1. Search open and closed issues and pull requests with several synonyms
   (`AGENTS.md` rule 10). If one covers the finding, suggest a comment on it.
2. Ask the user which to file.
3. File one issue per finding, with steps, expected and actual result, and the
   systems and versions tested. Small polish items can share one checklist issue.
4. Attach screenshots as described in `ui-consistency.md` § Attaching screenshots.
   Check each image for private data first.

A blocker means another candidate. Test the fix and the entries near it on the
new candidate, plus the first launch on both systems. The rest of the results
carry over if the code behind them didn't change; say so in the new report.

## 7. Clean up

Delete your VMs with their overlays and NVRAM files, the tunnels, the test servers
and the scratch directory. Check that `virsh list --all` shows only the original
VMs. Keep the screenshots until the issues are filed.
