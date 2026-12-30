# Blasto Stack Installer

Installs the whole Blasto stack: Core, Bots, Pulse, Vibe and Command Center. Blasto is free, and you need no Blasto account. The installer runs as an app with windows or on the command line. Both install on Cloudflare or on your own computer or server.

You type your email address, which becomes your sign-in, and choose where Blasto runs. For Cloudflare you also sign in there with your browser. The installer uses MySQL, files in Cloudflare R2 on Cloudflare or on local disk on your own server, and leaves email for later. Change any of those on the review screen before you install. The most you need to know is your domain name. The installer creates and stores every password and key itself. If you choose a MySQL server you already have, it asks for that server's sign-in. Cloudflare, a MySQL provider and the AI models that you connect can have their own prices. If you choose Gmail, Microsoft 365, Apple iCloud, custom SMTP, or Cloudflare Email Sending on your own computer or server, it asks for that mail sign-in and never shows it again.

## Open the app

1. Download the file for your computer from [blasto.dev/download](https://blasto.dev/download/) or from the [latest release](https://github.com/blastoinc/stack-installer/releases/latest) on GitHub.
2. Open it and start **Blasto Stack**.
   - Mac: open the `.dmg` and drag the app to Applications.
   - Windows: run the `.exe`, then use the Start menu.
   - Linux: open the `.AppImage`, or install the `.deb` and use the app menu.
3. Choose **Start** and follow the steps. The header **Theme** control keeps System, Light or Dark.

## Open the command line

The same download contains the command line. It asks the same questions.

| System | How to start it |
| --- | --- |
| Mac | In Terminal: `"/Applications/Blasto Stack.app/Contents/Resources/bin/blasto-stack"` |
| Windows | Start menu, **Blasto Stack command line** |
| Linux | Install the `.deb`, then run `blasto-stack`. This also works on a server without a screen. |

`blasto-stack update` moves every app to the newest version after a backup, and `blasto-stack undo` goes back. The app has the same two buttons. New versions come from GitHub, and the request says nothing about you or your install. `blasto-stack agent on` lets Blasto Core start updates on this computer. [How updates work](docs/INSTALL.md#update-blasto)

`blasto-stack show` repeats your addresses and sign-in. `blasto-stack --help` lists the options. `blasto-stack --demo` plays the steps without installing anything.

## The database choice

The installer uses MySQL for every app. On Cloudflare that is MySQL with Hyperdrive. On your own server the apps connect to MySQL there. Change this on the review screen if you want D1 or a MySQL server you already have.

| | On Cloudflare | On your own server |
| --- | --- | --- |
| **MySQL (default)** | MySQL with Hyperdrive. The installer creates the database after you accept its monthly price. | MySQL on the server. Hyperdrive exists only on Cloudflare, so the apps connect directly. |
| **D1** | One D1 database per app. No separate database to pay for. | Core uses D1. The other apps keep their data in MySQL on the server, because D1 is only available to them on Cloudflare. |
| **Use my own MySQL** | Hyperdrive connects to a MySQL server you already have, such as Amazon Aurora, Amazon RDS, Google Cloud SQL or one you run yourself. | The apps connect to that server directly. |

[What your own MySQL server needs](docs/INSTALL.md#use-my-own-mysql)

## The file storage choice

On Cloudflare the installer uses R2. On your own computer or server it uses local disk. Change this on the review screen if you want another place.

| | What it does |
| --- | --- |
| **Cloudflare R2 (default on Cloudflare)** | The installer creates a bucket in the Cloudflare account. No extra sign-in details are needed. |
| **Local disk (default on your own server)** | Files stay on this computer or server. No S3, R2, Azure or Google account is required. You may pick another folder. |
| **File servers (`node`)** | Optional `file_server` nodes keep the files. The installer starts them and load balances requests across the nodes. |
| **Other cloud storage** | Amazon S3, Azure Blob Storage or Google Cloud Storage. The installer never asks for cloud sign-in details. |

[Local disk and file servers](docs/INSTALL.md#choose-where-files-are-kept)

## Email delivery

A new install leaves email for later. Change this on the review screen if you want to set it up now. **Cloudflare Email Sending** stays available on Cloudflare and on your own computer or server. On a self-hosted install you can also use Gmail, Microsoft 365 with Graph or SMTP, Apple iCloud SMTP at `smtp.mail.me.com` port 587, or another SMTP server.

[How to choose email delivery](docs/INSTALL.md#choose-email-delivery)

## Computers and AI workers

This installer does not set up compute. [Blasto Node](https://blasto.dev/node/) does, as an app or with `blasto-node worker --control-plane <Core address> --execute` on the command line. The finish screen shows the command with your address filled in.

## More

- [Installation guide](docs/INSTALL.md) for customers
- [Maintainer guide](docs/MAINTAINERS.md): how it works, releases, known limits
- [Sign and distribute the installers](docs/CODE_SIGNING.md)
- [Release manifest](docs/RELEASE_MANIFEST.md): where the installer finds the packages and what it trusts
- [Report a problem or ask for a feature](https://github.com/blastoinc/bugs)

Use is governed by the [commercial license](LICENSE).
