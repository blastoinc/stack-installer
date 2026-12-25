# Blasto Stack Installer

Installs the whole Blasto stack: Core, Admin, Bots, Pulse, Vibe and Command Center, plus the billing table used by the website. It runs as an app with windows or on the command line. Both install on Cloudflare or on your own computer or server.

You sign in with your browser and choose where Blasto runs, where it keeps data, where it keeps files, and how it delivers email. The most you need to know is your domain name. The installer creates and stores every password and key itself. Local disk is the default for files, so localhost and self-hosted installs need no S3 or R2 account. If you choose a MySQL server you already have, it asks for that server's sign-in. If you choose Gmail, Microsoft 365, Apple iCloud, custom SMTP, or Cloudflare Email Sending on your own computer or server, it asks for that mail sign-in and never shows it again.

[core-safety](https://github.com/blastoinc/core-safety) is always on in front of Blasto Core on Cloudflare and Docker. It runs in `enforce` mode and blocks content requests if screening is unavailable. [Installing or upgrading](docs/INSTALL.md#core-safety-front-door) keeps your Core address unchanged.

## Open the app

1. Download the file for your computer from the release your Blasto contact sends you, or from the [CI run](https://github.com/blastoinc/stack-installer/actions/workflows/ci.yml) if you work at Blasto.
2. Open it and start **Blasto Stack**.
   - Mac: open the `.dmg` and drag the app to Applications.
   - Windows: run the `.exe`, then use the Start menu.
   - Linux: open the `.AppImage`, or install the `.deb` and use the app menu.
3. Choose **Sign in and start** and follow the steps. The header **Theme** control keeps System, Light or Dark.

## Open the command line

The same download contains the command line. It asks the same questions.

| System | How to start it |
| --- | --- |
| Mac | In Terminal: `"/Applications/Blasto Stack.app/Contents/Resources/bin/blasto-stack"` |
| Windows | Start menu, **Blasto Stack command line** |
| Linux | Install the `.deb`, then run `blasto-stack`. This also works on a server without a screen. |

`blasto-stack show` repeats your addresses and sign-in. `blasto-stack --help` lists the options. `blasto-stack --demo` plays the steps without installing anything.

## The database choice

| | On Cloudflare | On your own server |
| --- | --- | --- |
| **MySQL (recommended, more reliable)** | MySQL with Hyperdrive. The installer creates the database after you accept its monthly price. | MySQL on the server. Hyperdrive exists only on Cloudflare, so the apps connect directly. |
| **D1 (fine for many cases)** | One D1 database per app. No separate database to pay for. | Core uses D1. The other apps keep their data in MySQL on the server, because D1 is only available to them on Cloudflare. |
| **Use my own MySQL (optional)** | Hyperdrive connects to a MySQL server you already have, such as Amazon Aurora, Amazon RDS, Google Cloud SQL or one you run yourself. | The apps connect to that server directly. |

[What your own MySQL server needs](docs/INSTALL.md#use-my-own-mysql)

## The file storage choice

| | What it does |
| --- | --- |
| **Local disk (recommended)** | Files stay on this computer or server. No S3, R2, Azure or Google account is required. You may pick another folder. |
| **File servers (`node`)** | Optional `file_server` nodes keep the files. The installer starts them and load balances requests across the nodes. |
| **Cloud storage** | Cloudflare R2, Amazon S3, Azure Blob Storage or Google Cloud Storage. The installer never asks for cloud sign-in details. |

[Local disk and file servers](docs/INSTALL.md#choose-where-files-are-kept)

## Email delivery

The installer asks how Blasto sends system mail. You can set this up later. **Cloudflare Email Sending** stays available on Cloudflare and on your own computer or server. On a self-hosted install you can also use Gmail, Microsoft 365 with Graph or SMTP, Apple iCloud SMTP at `smtp.mail.me.com` port 587, or another SMTP server.

[How to choose email delivery](docs/INSTALL.md#choose-email-delivery)

## Computers and AI workers

This installer does not set up compute. [Blasto Node](https://blasto.dev/node/) does, as an app or with `blasto-node worker --control-plane <Core address> --execute` on the command line. The finish screen shows the command with your address filled in.

## More

- [Installation guide](docs/INSTALL.md) for customers
- [Maintainer guide](docs/MAINTAINERS.md): how it works, releases, known limits
- [Sign and distribute the installers](docs/CODE_SIGNING.md)
- [Account service contract](docs/ACCOUNT_API.md): the browser sign-in the installer needs

Use is governed by the [commercial license](LICENSE).
