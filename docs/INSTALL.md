# Install Blasto

## 1. Get an account

Go to [blasto.dev](https://blasto.dev). Request early access, or sign up with your invite code. You need this account once, to sign in to the installer.

## 2. Open the installer

Start the **Blasto Stack** app or its command line. The [README](../README.md) shows how for each system. The window follows your computer appearance. Use **Theme** in the header to keep **System**, **Light** or **Dark**. The installer remembers that choice. Choose **Sign in and start**. Your browser opens. Check that the page shows the same code as the installer and enter the email of your Blasto account. You receive an email with a second code. Enter it on the page and choose **Connect**. The installer continues by itself and fetches your license.

## 3. Choose where Blasto runs

**Cloudflare** is the easiest. Your domain must already be active in your Cloudflare account. Sign in to Cloudflare in the browser, then pick your domain from the list. The installer also offers **Also connect Cloudflare to Blasto Core**, already checked, so Vibe and Bots can use Cloudflare without a second sign-in. You can uncheck it, and you can disconnect Cloudflare later in Core.

**This computer or server** keeps your data on your own machine. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) first and open it once. Then choose:

- **Only this computer.** Nothing else to do.
- **My team, on my own domain.** Type your domain. If it does not point to your server yet, the installer shows the one DNS record to add where you bought the domain. The server must accept web traffic on ports 80 and 443.

Your website is not changed. Blasto adds its own addresses, such as `core.example.com`. If one of those names is already used in Cloudflare, it uses names such as `blasto-core.example.com`. It never replaces an address or app you already have.

## 4. Choose the database

The installer uses MySQL. On Cloudflare that is MySQL with Hyperdrive. Choose **Change** next to the database on the review screen if you want D1 or a MySQL server you already have. If you are not sure, keep MySQL.

On Cloudflare, MySQL is provided by PlanetScale and appears on your Cloudflare bill. You sign in to PlanetScale in the browser, or create a free login on the same page. The installer shows the price and waits for your yes. You pay until you delete the database, even when nobody uses it.

### Use my own MySQL

Choose this only if you or your company already have a MySQL server, for example Amazon Aurora MySQL, Amazon RDS, Google Cloud SQL or a server you run yourself. The installer does not create or bill anything for it.

It asks for five details. If someone else runs the server, ask them for these:

| Detail | Example |
| --- | --- |
| Server address | `db.example.com` |
| Port | `3306`, unless they tell you another |
| Database name | `blasto` |
| Username | `blasto` |
| Password | The password of that user |

They also need to know what Blasto expects:

- MySQL 8 or newer. MariaDB is not supported.
- An empty database that is only for Blasto, and a user with all permissions on it. The password can only have letters without accents, numbers and common symbols.
- **If Blasto runs on Cloudflare:** the server has a public address and offers encrypted connections (TLS). Its firewall accepts [Cloudflare's addresses](https://www.cloudflare.com/ips/) and, during the install, the computer that runs the installer.
- **If Blasto runs on your own server:** the MySQL server accepts connections from that computer. For MySQL on the same computer, type `localhost` as the address. MySQL must then also accept connections from Docker. A server with a public address needs a certificate that can be verified for its name. Amazon Aurora and RDS have one. Google Cloud SQL usually needs its private address instead.

The installer tests the connection before it continues and says what to correct. It signs in and creates and removes a small test table called `blasto_installer_check`. The password is kept in a file on this computer that only your user can read, and never appears in the log. The installer also tells you whether the connection is encrypted.

If the password changes later, open the installer again and sign in. It notices that the old password no longer works and asks for the new one. The server and database cannot be changed after the install has started, because your data is there. Backups and updates of this server remain your responsibility.

## 5. Choose where files are kept

On Cloudflare the installer keeps files in R2. On localhost and on your own server it keeps them on local disk, with no S3 or R2 account. Choose **Change** next to files on the review screen if you want another place. Leave the folder empty to use the default, or type another folder on this computer.

**File servers** start optional `file_server` nodes. The apps use the `node` backend. On your own server the installer runs those nodes in Docker and Caddy sends each request to the next node. On Cloudflare the installer uploads the nodes as Workers and puts a load balancer in front of them. Two nodes is the usual choice.

**Cloud storage** can use Cloudflare R2, Amazon S3, Azure Blob Storage or Google Cloud Storage. For R2 on Cloudflare the installer creates the bucket. It never asks for cloud sign-in details. If those details are already on this computer, it uses them. Otherwise add storage later in Core.

The file choice cannot be changed after the install has started, because your files are there.

## 6. Choose email delivery

A new install leaves email for later. Choose **Change** next to email on the review screen if you want to set it up now.

**Cloudflare Email Sending** uses Cloudflare to send from your domain. On Cloudflare the apps use the EMAIL binding and need no extra password. On your own computer or server the installer signs in to Cloudflare and asks for the sending secret. That secret is stored on this computer and never shown in the installer or the log.

On your own computer or server you can also choose:

| Provider | What you enter |
| --- | --- |
| **Gmail** | Your Gmail address and a Gmail app password. Mail goes through `smtp.gmail.com` on port 587. |
| **Microsoft 365** | SMTP at `smtp.office365.com` on port 587, or Microsoft Graph with the directory ID, application ID and application secret. |
| **Apple iCloud** | Your iCloud address and an Apple app-specific password. Mail goes through `smtp.mail.me.com` on port 587. |
| **Custom SMTP** | Server, port, whether to use TLS at once, username, password and from address. Port 587 uses STARTTLS. Port 465 uses TLS. |

The from address defaults to `noreply@` plus your domain. Passwords and secrets are typed without being shown, kept in a file that only your user can read, and written into the apps. The installer also writes `email.env.example` with the non-secret settings. That file never contains the password.

Mail delivery depends on the app. On your own server, Admin, Bots and Pulse require implicit TLS for SMTP with a password. The installer selects port 465 for Gmail in those apps. They cannot use a server that only offers STARTTLS. Vibe runs without its account mailer on your own server. The current Command Center Worker cannot use Cloudflare Email Sending.

## 7. Install and sign in

Choose **Install** and keep the window open. The apps are connected to each other for you. The last step, **Check every app**, confirms that each app is healthy, opens with your Blasto account and has finished its setup. Only then does the installer say that Blasto is ready.

At the end you see the address of each app and your account. One account opens every app: sign in once, and the other apps know you. When you sign out of one, you are signed out of all of them. The installer also registers the desktop and mobile apps of Vibe, Bots, Pulse and Command Center in Core for this shared sign-in. You do not need to set that up yourself. You add other people in Core and choose there which apps each person may open. Save the password in your password manager. You can open the installer again on the same computer to see it.

Two things are different on your own computer or server:

- Vibe asks for the email and password in a small browser window, also when you are signed in to the other apps. Signing out of the other apps does not close it.
- With **Only this computer**, Command Center is installed, but you cannot sign in to it yet. It needs your own domain.

If you chose **Set up later**, the setup lists inside the apps can still show an open step for email. You can add AI providers, computers and phones when you need them.

If you run the installer with `XAI_API_KEY`, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` in its environment, it supplies those keys to Core as shared defaults. Remove any keys you want to keep private from the installer's environment before starting. Keys saved in Core take priority.

## Core-safety front door

[core-safety](https://github.com/blastoinc/core-safety) is always on. Every request to Blasto Core goes through it. For now it runs in `shadow` mode with fail mode `open` while false positives are tested. It logs what it would block and lets it pass, except child sexual abuse material, which is always blocked. Core stays private and verifies each request with an Ed25519 public key. The installer generates the matching keys and reuses them on retries.

To upgrade an older installation, run the installer again from the same account with your saved installer folder. Confirm the review screen to put core-safety in front of Core at the same address. Allow for a brief interruption during the switch. If the release lacks core-safety, the installer stops before creating databases.

No settings are needed. Remove `BLASTO_CORE_SAFETY=0` or any settings that conflict with `CORE_SAFETY_MODE=shadow` and `CORE_SAFETY_FAIL_MODE=open` before starting the installer.

### Cloudflare

Choose Cloudflare and your domain as usual. Review Worker and AI usage charges under your Cloudflare plan before installing. The core-safety Worker gets the public Core address and calls the private Core Worker through a service binding. Keep using the displayed address for apps and Blasto Node.

### On-premise with Docker

Choose this computer or your team domain. On localhost, core-safety listens at `http://localhost:8765`. For a domain, Caddy forwards the Core hostname to core-safety on port 8765. Core listens only at `127.0.0.1:8766` inside Docker. Leave that port unpublished. Use the displayed Core address for every client.

## Update Blasto

Open the installer on the computer you installed Blasto from. It shows your version and **Check for updates**. On the command line, run `blasto-stack update`. `blasto-stack update --check` only tells you whether there is a new version.

All apps move to the new version together. The installer downloads and checks everything first, then makes a backup, then updates one app after the other and checks each one. On your own server the apps are not available while the backup is made, usually for a few minutes. The backup needs about as much free disk space as your data.

If an app does not work with the new version, the previous version comes back by itself and the installer tells you. If you notice a problem later, choose **Go back to version** in the installer or run `blasto-stack undo`. What you saved since the update stays, unless the older version cannot read it. In that case the backup from before the update comes back and later changes are lost. You can go back until the next update. With D1 on the free Cloudflare plan the backup of the data lasts 7 days, on a paid plan 30.

Files that you keep in a folder you chose, or in R2, S3, Azure or Google storage, are not part of the backup.

Blasto never signs in to your Cloudflare account or your server for an update. Everything runs from your computer.

### Update from Blasto Core

You can also update from the **System** page of Blasto Core. Turn it on once: choose **Allow updates from Core** in the installer, or run `blasto-stack agent on`. It is off until you do.

A small program then starts together with your user account and asks your own Core every half minute whether it should do something. Nobody can connect to your computer through it. It only updates, goes back or looks for a new version, and it only installs releases that Blasto signed. It uses the Cloudflare or Docker access that is already on this computer. **Stop allowing updates from Core**, or `blasto-stack agent off`, ends it.

**Install updates automatically** is a second switch in Core, also off until you turn it on. Updates then start between 2 and 5 in the morning, in the time zone of this computer. The computer has to be on. A version that did not work, or that you went back from, is not installed again by itself. An update that Cloudflare could not take back always waits for you.

On a Mac, the app must be in Applications. On Linux, use the `.deb` file. The AppImage cannot start by itself.

## If something stops

Read the message and choose **Try again**. The installer continues where it stopped and keeps what it already created. If it stops again, open the technical log and send it to support@blasto.dev. Passwords and keys the installer knows are removed from the log.

To repair an existing install, open the installer on the same computer, sign in and choose **Install** again. The last check signs in to Core with the password from this installer. If you changed that password, or turned on a second sign-in step, the check stops at Core. Undo that change before a repair and make it again afterwards.

If an older version of this installer set up your apps, a repair moves them to the shared account. Command Center loses its separate sign-in. A repair also registers the desktop and mobile apps in Core. Names and addresses that you changed there stay.
