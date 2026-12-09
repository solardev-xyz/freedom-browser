# Troubleshooting

## ChatGPT connection fails

- If the sign-in browser shows a Freedom-branded error page, open **Details for support** and copy those details when reporting the problem. They identify the failed stage, Freedom version/platform, and recognized OpenAI HTTP/error codes or request ID when available.
- Freedom also shows the explanation and a **Details for support** disclosure under Settings > AI > Models & providers. A deliberate cancellation has no support report there.
- Share the support text, not the browser address: sign-in and callback URLs can contain temporary credentials. The report excludes callback values, tokens and raw server responses.
- If the error appears on OpenAI’s own website before returning to Freedom, our callback page cannot explain it. Share the visible error message without including the address.

## Swarm node (Ant) fails to start

- Check the Nodes panel for the reported state and error.
- Freedom automatically detects managed-port conflicts and persists a free profile port.
- For source builds, confirm that `npm run ant:download` installed the binary for the current platform.
- Check the application log for Ant startup, configuration, or identity errors.

## IPFS fails to start

- IPFS uses the embedded `freedom-ipfs` native addon and does not open a loopback API or gateway port.
- For source builds, rerun `npm run ipfs:download` and confirm the addon target matches the current OS and architecture.
- On Linux, the addon needs glibc 2.39 or newer (Ubuntu 24.04, Debian 13, Fedora 40 or later). On an older system the IPFS switch in the Nodes panel is greyed out, and IPFS pages explain why. Use your own IPFS node instead: choose **Use external node** for IPFS under **Settings → Nodes** ([#350](https://github.com/solardev-xyz/freedom-browser/issues/350)).
- Check the Nodes panel and application log for native startup diagnostics.

## Radicle fails to start

- Ensure Radicle is enabled for the profile under **Settings → Nodes**
- Radicle runs in-process through the `libradicle` addon, so there are no managed ports and no daemons to conflict with
- Ensure `libradicle.node` exists in `radicle-bin/<platform>-<arch>/` for source builds (packaged builds use `radicle-bin/` under the app's resources directory); rerun `npm run radicle:download` if it is missing
- Ensure Git is installed and available on `PATH` — it is needed for GitHub repository imports
- If starting for the first time, Freedom creates a Radicle identity automatically
- Check terminal output for specific error messages
- For a fresh Radicle identity and repository store, create a new browser profile

## Myotis fails to start or synchronize

- Confirm `npm run myotis:download` installed the native addon for the current OS and architecture.
- Check the separate Ethereum and Gnosis controls under **Settings → Nodes → Startup** and the Nodes panel.
- Review the application log for native-addon load, peer, or synchronization errors.

## Tor or `.onion` access fails

- Ensure **Settings → Advanced → Enable Tor (.onion access)** is enabled.
- For source builds, run `npm run tor:download`; it requires a Rust toolchain and builds Arti for the host — macOS, Linux, and Windows x64 (on Windows it also needs the x64 MSVC tools). Releases cut after Windows Arti bundling landed (September 2026) carry Arti on macOS arm64, Linux x64/arm64 and Windows x64; a Windows release older than that bundles none, so update to the latest build. The Tor rows stay hidden whenever no Arti is bundled — an older Windows release, or a source build that skipped the download.
- Check the Nodes panel for Arti bootstrap status and the active profile's SOCKS5 endpoint.
- Freedom fails closed for `.onion` traffic if Arti exits, so restart Tor rather than expecting a direct-network fallback.

## Switching profiles on Linux shows "Freedom is ready"

GNOME on Wayland only brings a window to the front when the request carries an
activation token from your own click or key press; without one it posts
"Freedom is ready" instead. Freedom passes the token along when you switch to a
profile that is already open from the profile menu or from a dock launcher for
that profile, on the installed `.deb` or pacman package. The switch from the
profile menu goes through `xdg-open`, so it needs the package's
`freedom.desktop` to handle the profile-switch scheme:
`xdg-mime query default x-scheme-handler/x-freedom-profile` should print
`freedom.desktop`. X11 sessions never needed this.

Two ways in still end with the notification on Wayland (observed on GNOME 46,
October 2026), because the launch that reaches the open profile has no token
to pass on:

- Running `freedom --profile=<id>` from a terminal while that profile is open.
- Picking a profile launcher from the Activities overview search while that
  profile is open.

Click the notification, or switch from the profile menu or the dock instead.
The profile menu uses `xdg-open` only when the installed `freedom.desktop`
starts the very Freedom you are running. An AppImage without desktop
integration, a source build, or an AppImage running beside an installed
`.deb` (whose `freedom.desktop` starts the `.deb`'s binary) falls back to the
older focus request and shows the notification.

The profile-switch scheme only ever brings an already-open profile to the
front. Any program can run `xdg-open x-freedom-profile:<id>`, including a page
in another browser once you confirm its prompt, so it opens no links, never
starts a profile that is closed, and leaves the profile a plain `freedom`
launch opens unchanged.

## Using an external node

- If you have a system-wide Swarm node or Tor SOCKS5 proxy running, configure external mode in **Settings → Nodes**. Radicle has no external mode; it always runs as the profile's embedded node
- External mode is per profile and per protocol
- A Swarm node at a `.onion` address isn't supported yet. Freedom talks to the Swarm API outside Tor, so Settings refuses such an address ([#360](https://github.com/solardev-xyz/freedom-browser/issues/360)). An external IPFS gateway at a `.onion` address works while Tor is running
- The Nodes panel shows external/shared status when connected to an external node
- Freedom does not stop external nodes on quit

## Passkeys

- **Windows:** sites get Windows' own passkey dialog, the one Edge and Chrome use. It offers a phone (by QR code) and a security key (checked on a Freedom 0.8.9 nightly build). Passkeys stored on the PC (Windows Hello) should show up too on an account with a PIN, used at the machine rather than over Remote Desktop; that part is untested.
- **macOS:** on Apple silicon Macs and Intel Macs with a T2 chip, sites can save a passkey on the Mac and you sign in with Touch ID ([#5](https://github.com/solardev-xyz/freedom-browser/issues/5)). When a site finds several of its passkeys, Freedom asks which one to use. Each passkey is stored on that Mac only: it does not sync through iCloud, and passkeys saved in Apple Passwords, 1Password or other password managers are not offered yet. Private windows don't offer Touch ID, because a passkey saved there could never be used again. In a private window you can still sign in with a security key (Freedom asks which account to use when the key holds several for the site), but registering a new one works only on sites that ask for a security key specifically; a site that leaves the choice open is refused there, since it could pick Touch ID. A build of Freedom you made yourself, without Freedom's Apple provisioning profile, offers security keys only.
- **Linux:** only a USB security key that needs no PIN can work, and that is untested. Any other request (a key with a PIN, a phone, a passkey stored on the computer or in a password manager) shows no prompt. It fails after about three minutes when the site sets a short timeout, can fail at once when a key asks for its PIN, and can stay pending for hours when the site sets no timeout at all. Sites may still offer passkeys, because Chromium reports phone sign-in as available whenever a Bluetooth adapter is present. The gaps are in Electron and the Linux desktop ([#733](https://github.com/solardev-xyz/freedom-browser/issues/733)).
- **`bzz://`, `ipfs://` and ENS pages, on every platform:** passkeys fail at once with a `SecurityError`. Chromium only allows them on `https` pages, `localhost` and extensions.

## ENS resolution not working

- Verify internet connectivity
- Open the address-bar verification details to inspect the Colibri or RPC result.
- Review **Settings → Networks**: Chains, RPC Providers, and Name Resolution.
- For development, prepend a custom mainnet endpoint with `ETH_RPC`.

## Content not loading

- Ensure the relevant Ant, IPFS, Radicle, Myotis, or Tor component is running in the Nodes panel; enable optional integrations in Settings first.
- Verify the Swarm reference (64 or 128 hex), CID, or Radicle ID is correct
- Open **Menu (☰) → Developer Tools** and check the page's console for error messages
