# FAQ and troubleshooting

## Why use Avapeek instead of Instagram, a shared album or a family photo app?

See [Why Avapeek?](why-avapeek.md) for an honest comparison, including the trade-offs.

## Is there a hosted version?

Not yet. A hosted version is planned for people who cannot or do not want to self-host. Watch the GitHub repository for news.

## Can I reset a forgotten password?

Yes, if you saved a **recovery key** (Settings → Security): use "Forgot password?" on the sign-in page and you keep every album. Without one, an album owner can create a password reset link for you from kid settings (owners are reset by whoever runs the server, with `php artisan avapeek:password-reset {email}`). A reset link gives you new keys, so family admins have to share each album with you again, and albums only you could open are lost. See [security.md](security.md#password-loss). You can change your password while logged in (Settings), which re-wraps your keys.

## I lost my database. Can I recover the photos?

No. The database holds the wrapped keys; the bucket alone is unreadable ciphertext. Back up both ([backups](installation.md#backups)). The scheduler makes a nightly database dump automatically; check that it reaches a destination separate from your photos ([storage](storage.md#database-backups)).

## "Registration is by invitation only"

Only the first account can register freely. Others need an invite link created by a child's admin.

## The page loads but nothing works, or I get CORS errors

- `APP_URL` and `FRONTEND_URL` in `backend/.env` must be exactly the URL in your browser (scheme, host, port). Recreate the backend afterwards: `docker compose -f docker-compose.prod.yml up -d`.
- The frontend calls `/api` on the same origin. Your reverse proxy must forward `/api/*` (and `/photos/*` for Garage) to the stack, not just `/`.
- Passkeys need HTTPS (or `localhost`) and `FRONTEND_URL` to match the origin.

## How do my relatives reach it from outside my home?

Use a Cloudflare Tunnel for most home installs, optionally with Cloudflare Access in front of it, or a VPN if your whole family will really use one. Do not forward port 88 on your router: the app needs HTTPS. See [Reaching Avapeek from outside your home](installation.md#reaching-avapeek-from-outside-your-home).

## Login or encryption fails on a remote server over HTTP

Browsers expose the Web Crypto API only in secure contexts (HTTPS or `localhost`). Put TLS in front, see [Reaching Avapeek from outside your home](installation.md#reaching-avapeek-from-outside-your-home).

## Photos upload but never display (Garage)

Presigned URLs must resolve to your own origin. Check `AWS_TEMPORARY_URL` equals `APP_URL` and that your proxy forwards `/photos/*`. Test as described in [storage.md](storage.md#what-storagecheck-does-not-cover).

## `SignatureDoesNotMatch`

- Garage: the `Host` header must be `garage:3900` when the request reaches Garage; the bundled Caddy sets it. If you route `/photos/*` to Garage in your own proxy, set it there too. `AWS_TEMPORARY_URL` must be the exact public origin.
- External providers: wrong secret, wrong `AWS_DEFAULT_REGION`, or wrong `AWS_USE_PATH_STYLE_ENDPOINT` (`true` for Garage, `false` for AWS/B2/R2).
- `php artisan storage:check` prints a hint for each.

## Images fail in the browser with a CORS error (external S3)

The browser fetches presigned URLs from the provider, so the bucket needs a CORS rule allowing `GET`/`HEAD` from your origin. Copy-paste rules are in [storage.md](storage.md).

## Uploads are rejected or the quota looks wrong

- Request bodies above 64 MB are refused. Make sure your proxy allows them (`client_max_body_size` for nginx).
- The limit comes from `STORAGE_LIMIT_BYTES`, or 90% of the free space on `STORAGE_VOLUME_PATH`, or is unknown. For external providers `STORAGE_VOLUME_PATH` should be empty ([configuration.md](configuration.md#storage-quota)).

## Port 88 is already in use

`docker-compose.prod.yml` publishes Caddy on host port 88. Stop whatever uses it, or change the port mapping in the compose file (`"88:80"`). Remember to point your TLS proxy at the new port.

## `up.sh` says Compose is too old

Install Docker Compose v2.20 or newer (`docker compose version`). Older versions do not support optional `depends_on`.

## `up.sh` cannot pull images

The release images are published by the maintainers' CI on tagged releases. If none exist for your architecture or version, use `./up.sh --build`.

## The backend container restarts

`docker compose -f docker-compose.prod.yml logs backend`. Typical causes: empty `APP_KEY`, database password mismatch between `.env` and `backend/.env`, or an old database volume with a different password (the password only applies when the volume is first created).

## Does removing a family member revoke their access to photos?

It removes their access through the app, but keys are not rotated, so someone who already saved the keys or decrypted photos retains them. See [limitations](security.md#known-limitations).

## Is it audited?

No.
