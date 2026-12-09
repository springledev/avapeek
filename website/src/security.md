---
title: How the encryption works
---

# How the encryption works

Avapeek encrypts photos in your browser before they leave your device. The server and the storage bucket only ever receive scrambled data (ciphertext) that they cannot open.

## What happens to a photo

```
 Your phone or computer                        Server and storage
+--------------------------+                 +--------------------------+
|  photo, thumbnail,       |                 |                          |
|  EXIF, tags, comments    |                 |  database:               |
|          |               |                 |    wrapped keys,         |
|          |  encrypt      |   ciphertext    |    encrypted metadata    |
|          v               | --------------> |                          |
|  unreadable ciphertext   |                 |  bucket:                 |
|                          |                 |    encrypted photos      |
+--------------------------+                 +--------------------------+
     keys never leave                            nothing here can be
     your device                                 opened without them
```

Viewing works the other way round: your browser downloads the ciphertext and decrypts it locally.

## The keys

```
your password
     |  stretched in the browser (PBKDF2, 600,000 rounds)
     v
your key  ----------  never sent to the server
     |
     +-- unlocks --> a key per child, shared with that child's family
                          |
                          +-- unlocks --> a key per photo
                                               |
                                               +-- encrypts the photo, thumbnail,
                                                   EXIF and comments
```

Your password is never sent anywhere. The server receives a one-way hash it can check at login, but cannot turn back into your password or your key.

When you invite a relative, your browser hands them the child's key, locked so only their account can open it. That is how they can see that child's photos and nothing else.

## What stays private

Encrypted on your device, so the server cannot read them:

- photos, thumbnails and blur-up previews
- EXIF data, including location
- original filenames
- your children's names and birth dates
- tag names
- comments
- your password and every key

## What the server can see

Some details are needed to run the app and are not encrypted today: account emails and names, who belongs to which family, and when photos were taken and how big they are. Anyone with the database can see that a family has 40 photos from last June, but not what is in them.

## Password loss

Your password unlocks your keys, so nobody can simply reset it. Save a **recovery key** in Settings → Security: with it, "Forgot password?" lets you choose a new password and keep everything.

Without a recovery key, an album owner can send you a password reset link. You get new keys, so family admins share each album with you again, and albums only you could open are lost. The link works for 24 hours, and the key is in the part after `#`, so the server never logs it.

Back up your database if you self-host. It holds the locked keys, and the photos cannot be opened without it.

## Known limitations

- **Removing a member does not change the key.** They lose access in the app, but anything they already downloaded stays readable to them.
- **Your device holds decrypted copies.** Viewed photos are cached on your device. Log out on shared computers.
- **When you self-host, keep the server secure.** The app is served from your server, so someone who breaks into it could change the app.
- **A view-only link is as private as wherever you paste it.** Anyone with the link can see the photos in it until it expires or you revoke it. The key is in the part of the link after `#`, which browsers never send to the server.
- **An album archive is as strong as its passphrase.** Anyone with the file can try to guess it, and a forgotten passphrase cannot be recovered.
- **Not independently audited** yet.

## Full details

The complete security model covers every algorithm, parameter, database column and edge case. It lives in the repository: [docs/security.md on GitHub](https://github.com/springledev/avapeek/blob/master/docs/security.md). To report a problem privately, see the [security policy](/security-policy).
