# Changelog

All notable changes to Avapeek are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/). The git tag `vX.Y.Z` is the single source of truth for a version.

## [Unreleased]

## [0.3.0] - 2026-12-09

### Added

- Recovery key: create one in Settings → Security and keep it somewhere safe. If you forget your password, "Forgot password?" on the sign-in page lets you choose a new one with it, and every album stays readable. Settings reminds you until you have one
- Password reset links: an album owner can create a one-time link for a member who has no recovery key, from the member's sheet in kid settings. The link works for 24 hours and can be cancelled. The member gets new keys, so album owners and admins share each album with them again; albums only they could open are lost
- `php artisan avapeek:password-reset {email}` creates the same link for any account, including album owners, who can't be reset from the app. `--clear-mfa` also removes the account's two-factor methods
- People waiting for access now show a warning when they reset their password, so admins check with them before sharing albums again

### Changed

- Dependencies updated

### Upgrading

- Run the database migration. It only adds columns, and nothing needs re-entering
- After the update, each person's browser adds recovery copies of their album keys the next time they sign in. An album is only covered by a recovery key once that has happened

## [0.2.0] - 2026-12-09

### Added

- View-only links: select photos and create a link anyone can open without an account. The key is in the part of the link after `#`, which never reaches the server. Links can expire after 1, 7 or 30 days, can be revoked from kid settings, and stop working if the person who made them leaves the album
- Album archives: "Move / back up album" in kid settings saves an encrypted `.avapeek` file protected by a passphrase you choose, and "Import album" restores it on any Avapeek instance, hosted or self-hosted. Photos stay encrypted the whole way. Comments keep their author's name, marked "(imported)"; members are invited again on the new instance

### Changed

- Children's names and birth dates are now encrypted in the browser, so the server can no longer read them. Album links use random IDs instead of the child's name
- Invite links carry a key after `#` so the invite page can still show the child's name. Copying a pending invite again from a different device gives a link without it, and the invite page then says "an album"

### Upgrading

- **Breaking:** the database migration removes existing children's names and birth dates, because the server cannot encrypt them. Each album shows as "Album" afterwards; open kid settings and enter the name and birth date again

## [0.1.3] - 2026-11-04

### Changed

- The storage section in Settings now follows the app's theme in light and dark mode
- Avatars in Recents now use the same themed kid colors as the rest of the app
- The README and website now show screenshots of the app, made with demo data

### Fixed

- The tab bar's shadow now suits dark mode instead of using the light theme's color
- The banner about people waiting for approval now has space between it and the feed toolbar

## [0.1.2] - 2026-11-03

### Added

- `up.sh` generates the Web Push (VAPID) key pair when none is set, so push notifications work on new installs without a manual step. It also sets `VAPID_SUBJECT` to the instance's `https://` URL while it is still the placeholder. Existing keys are never replaced, and `PUSH_ENABLED=false` keeps push off
- `php artisan avapeek:demo-seed` fills an empty instance with a made-up family (generated pictures, encrypted exactly as the browser does) and `avapeek:demo-clear` removes it again, so you can try Avapeek before committing to it. `./up.sh --demo` does this as part of the install
- Documentation for letting your family reach a self-hosted install from outside your home: Cloudflare Tunnel, Cloudflare Access, a VPN or your own reverse proxy, with the trade-offs of each
- `UPSTREAM_TRUSTED_PROXIES` and `UPSTREAM_CLIENT_IP_HEADER` settings for installs behind a TLS proxy or Cloudflare Tunnel, off by default
- The photo Info panel shows the date taken, who uploaded the photo and its original filename
- Settings now shows how much storage is used, with a retry when it cannot be loaded
- Settings now shows the app version, to include in bug reports
- Sign-in and registration now explain that Avapeek needs HTTPS when opened over plain HTTP, and link to the installation guide
- Pending invites can be copied again with a Copy link button, in Settings and in kid settings

### Changed

- Admins now approve or decline each person waiting for an album, seeing their name and the album; a key is only shared on Approve, and declining removes them from the album
- Waiting screens and notifications now say an admin has to approve you, or that you can approve or decline someone
- Leaving or deleting a child now refers to their album, such as "Leave Emma's album", across the settings page and its confirmations
- Removed the non-functional favorite heart from the photo viewer
- The "On this day" card on the feed is now a compact single-row strip of small thumbnails so it no longer pushes the feed off the first screen
- After uploading, the "photos added" notice has a View button that opens Recents, where the new photos are at the top
- The family list in kid settings is ordered owner first, then admins, then members
- The feed no longer requests the same page twice on load or when you scroll, and no longer fetches comments for photos you have not opened
- Waiting family members are checked for far less often when moving between pages, which keeps the app well inside the request limit
- Kids and pending invites are loaded once and shared between Settings pages instead of being requested again on each page, and tag lists that fail to load are not retried straight away
- The API allows 180 requests a minute per user instead of 60, so flicking quickly through photos no longer hits the limit; sign-in and other sensitive routes keep their stricter limits

### Fixed

- Login, registration, MFA and invite preview rate limits apply per client instead of being shared by the whole instance, and forged forwarding headers cannot get around them
- A failed load of the feed, recent uploads, kids list or member list now shows an error with a retry button instead of an empty state, and a failed refresh no longer clears photos already on screen
- The service worker never finished installing on any device, because the app icons were listed twice in its precache. Push notifications and the offline app shell now work
- Turning on notifications can no longer hang with the toggle greyed out: if the browser does not finish a step within 10 seconds, the app stops and says which step failed
- The frontend container healthcheck now uses `127.0.0.1` instead of `localhost`, so installs on IPv6-capable hosts no longer report the frontend as unhealthy
- View-only members no longer see the invite link button in kid settings, which they could not use

## [0.1.1] - 2026-11-02

### Changed

- The app's favicon now uses the full Avapeek logo, matching the installed app icon
- Release images are built on native amd64 and arm64 runners instead of under emulation, and a release is only published once both architectures are available for every image
- Documentation is published at [avapeek.com](https://avapeek.com), including a getting started guide for invited family members

### Fixed

- On iPhone and iPad, Settings now shows Notifications in a Safari tab too, with a hint to add Avapeek to the Home Screen first, instead of hiding it
- Logged-out API requests without a JSON `Accept` header return a 401 instead of a 500

## [0.1.0] - 2026-11-02

First public release.

### Added

- Laravel 13 API (PHP 8.5) with PostgreSQL and Redis, and a mobile-first Vue 3 progressive web app
- Photo upload with client-side thumbnails and low-quality placeholders, a unified feed, recents and a photo viewer with prev/next navigation
- Per-child "families" with owner, admin and member roles, optional view-only members, and invite links with pending-invite revoke
- Encrypted per-child tags, date and month filters, and a memories view
- Encrypted photo comments, with comment-count badges in the feed
- Multi-select with bulk download, remove, tag and share to another child
- Export of a child's photos with names and metadata, so there is no lock-in
- Web push notifications and in-app notifications for admins when someone joins or comments, with per-user settings
- Clear waiting state for new members until an admin shares the album key, with a "Remind admins" button, admin badges and banner, and access requested / access granted push notifications
- Optional two-factor authentication: TOTP, passkeys and recovery codes
- Password change with re-wrapping of keys, and invite key sharing between members
- Storage in the bundled Garage or any S3-compatible provider, with `storage:check`, quota reporting and storage reconcile
- `backup:database` and `backup:verify` commands with a scheduled backup
- Dark mode, empty states, loading states and safe-area handling for the installed app
- `up.sh` installer that generates secrets, pulls images, starts the stack and runs migrations
- Multi-arch (amd64, arm64) container images published to GHCR on version tags, with a GitHub Release for each tag
- Documentation for installation, configuration, storage and the security model

### Security

- Photos, thumbnails, placeholders, EXIF, filenames, tag names and comments are encrypted with AES-GCM in the browser; the server only stores ciphertext
- The password is never sent to the server, only a one-way auth hash; keys are derived with PBKDF2 (600,000 iterations)
- Per-photo keys are wrapped by per-child keys, which are wrapped by the user key, using random IVs
- Photo access is checked through child membership on every request
- Push endpoints are guarded against SSRF
- Strict Content-Security-Policy and other security headers on the bundled Caddy, with the storage origin derived automatically for external S3 providers
- Security reports go through private vulnerability reporting

### Known limitations

- Some metadata is plaintext: child names, photo dates, sizes and types, membership, and comment timing
- No key rotation when a member is removed or leaves; removal revokes app access, not cryptographic access
- No password recovery, and the cryptography has not been independently audited
- See [docs/security.md](docs/security.md) and [docs/roadmap.md](docs/roadmap.md) for details
