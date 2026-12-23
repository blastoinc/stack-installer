# Install Blasto

## 1. Get an account

Go to [blasto.dev](https://blasto.dev). Request early access, or sign up with your invite code. You need this account once, to sign in to the installer.

## 2. Open the installer

Start the **Blasto Stack** app or its command line. The [README](../README.md) shows how for each system. Choose **Sign in and start**. Your browser opens. Check that the page shows the same code as the installer and enter the email of your Blasto account. You receive an email with a second code. Enter it on the page and choose **Connect**. The installer continues by itself and fetches your license.

## 3. Choose where Blasto runs

**Cloudflare** is the easiest. Your domain must already be active in your Cloudflare account. Sign in to Cloudflare in the browser, then pick your domain from the list.

**This computer or server** keeps your data on your own machine. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) first and open it once. Then choose:

- **Only this computer.** Nothing else to do.
- **My team, on my own domain.** Type your domain. If it does not point to your server yet, the installer shows the one DNS record to add where you bought the domain. The server must accept web traffic on ports 80 and 443.

Your website is not changed. Blasto adds its own addresses, such as `core.example.com`. If one of those names is already used in Cloudflare, it uses names such as `blasto-core.example.com`. It never replaces an address or app you already have.

## 4. Choose the database

MySQL is recommended because it is more reliable. D1 is fine for many cases.

On Cloudflare, MySQL is provided by PlanetScale and appears on your Cloudflare bill. You sign in to PlanetScale in the browser, or create a free login on the same page. The installer shows the price and waits for your yes. You pay until you delete the database, even when nobody uses it.

## 5. Install and sign in

Choose **Install** and keep the window open. At the end you see the address of each app and one sign-in for all of them. Save the password in your password manager. You can open the installer again on the same computer to see it.

Command Center is installed too, but you cannot sign in to it until Blasto connects an identity service.

## If something stops

Read the message and choose **Try again**. The installer continues where it stopped and keeps what it already created. If it stops again, open the technical log and send it to support@blasto.dev. Passwords and keys the installer knows are removed from the log.

To repair an existing install, open the installer on the same computer, sign in and choose **Install** again.
