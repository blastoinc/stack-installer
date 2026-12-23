# Sign and distribute the installers

Signing is an option of the build and is off by default. Every pull request builds unsigned packages and needs no credentials.

| System | What is signed | How |
| --- | --- | --- |
| Mac | The app, with a Developer ID Application certificate. Apple then notarizes it. | GitHub Actions |
| Linux | The `.AppImage` and `.deb`, each with a separate GPG signature (`.asc`) | GitHub Actions |
| Windows | Every program in the app, the uninstaller and the installer | Azure Artifact Signing |

## Build signed packages

1. Finish the setup below for each system you want to sign.
2. Open **Actions → CI → Run workflow**, select `main`, check **Sign the packages** and start it. GitHub shows this form once the workflow is on `main`. On the command line: `gh workflow run ci.yml --ref main -f sign=true`.
3. Download the `Blasto-Stack-signed-<system>` artifacts from the finished run.

If a setting is missing, the job for that system fails and names it. It uploads nothing, so an unsigned package never appears under a signed name. The other systems continue. The jobs also check the finished signatures before the upload. A signed run publishes nothing.

## Where the settings go

Open **Settings → Secrets and variables → Actions** in this repository. Add the names below under **Secrets** or **Variables** as listed. GitHub offers environments for private repositories only on paid plans, so these are repository settings. Everyone with write access to this repository can use them in a workflow. Keep that group small.

The commands below use the [GitHub CLI](https://cli.github.com/) from a checkout of this repository. They keep keys out of the shell history.

## Mac: Developer ID and notarization

You need a paid [Apple Developer Program](https://developer.apple.com/programs/) membership. Only its Account Holder can create the certificate.

1. On a Mac, open **Xcode → Settings → Accounts**, select the team and choose **Manage Certificates → + → Developer ID Application**.
2. In **Keychain Access → My Certificates**, select **Developer ID Application: ...**. Check that a private key is listed below it. Choose **File → Export Items**, save it as `certificate.p12` and set a strong password.
3. Sign in at [account.apple.com](https://account.apple.com/) and create an **app-specific password** under **Sign-In and Security**. Notarization uses it instead of your normal password.
4. Copy the **Team ID** from **Membership details** in your [developer account](https://developer.apple.com/account).
5. Save the five secrets:

| Secret | Value |
| --- | --- |
| `MAC_CERTIFICATE` | `certificate.p12` as Base64 |
| `MAC_PASSWORD` | The password of `certificate.p12` |
| `APPLE_ID` | The email address of the Apple account |
| `APPLE_APP_SPECIFIC_PASSWORD` | The app-specific password |
| `APPLE_TEAM_ID` | The Team ID, ten characters |

```sh
base64 -i certificate.p12 | gh secret set MAC_CERTIFICATE
gh secret set MAC_PASSWORD
gh secret set APPLE_ID
gh secret set APPLE_APP_SPECIFIC_PASSWORD
gh secret set APPLE_TEAM_ID
```

Each command without a file asks for the value. Then move `certificate.p12` to a safe place outside the repository.

These are the names that Blasto Node uses. GitHub cannot copy a secret from one repository to another, so enter them here again.

## Linux: GPG key

1. Create a key that is used only for these packages. Choose a strong passphrase when asked.

```sh
gpg --quick-generate-key "Blasto Inc <support@blasto.dev>" ed25519 sign 3y
gpg --fingerprint support@blasto.dev
```

2. Save the two secrets:

| Secret | Value |
| --- | --- |
| `LINUX_GPG_PRIVATE_KEY` | The private key, including the `BEGIN` and `END` lines |
| `LINUX_GPG_PASSPHRASE` | Its passphrase |

```sh
gpg --armor --export-secret-keys support@blasto.dev | gh secret set LINUX_GPG_PRIVATE_KEY
gh secret set LINUX_GPG_PASSPHRASE
```

3. Keep an offline copy of the private key, the passphrase and the revocation certificate that GPG created. Extend the key before it expires and save the secret again.

The signed artifact also contains the public key as `blasto-signing-key.asc`. Customers need it to verify a package. Linux does not check these signatures by itself.

## Windows: Azure Artifact Signing

This uses the same settings as the [Windows signing of the Blasto compiler](https://github.com/blastoinc/blasto/blob/main/packaging/windows/SIGNING.md). GitHub signs in to Azure with a short-lived identity (OIDC), so no key or password is stored.

1. You need an Azure Artifact Signing account with an active **Public Trust** certificate profile and a Microsoft Entra app that may use it. If the compiler setup exists, use the same ones. Otherwise follow the [guide of the compiler](https://github.com/blastoinc/blasto/blob/main/packaging/windows/SIGNING.md#set-up-azure-artifact-signing) first. The app needs the role **Artifact Signing Certificate Profile Signer** on that profile.
2. Let this repository use the app. Open **Microsoft Entra ID → App registrations → your app → Certificates & secrets → Federated credentials → Add credential → Other issuer** and enter:

| Field | Value |
| --- | --- |
| Issuer | `https://token.actions.githubusercontent.com` |
| Subject | `repo:blastoinc@372207722/stack-installer@1508549832:ref:refs/heads/main` |
| Audience | `api://AzureADTokenExchange` |
| Name | `stack-installer-main` |

The subject allows only runs on `main`. The credential of the compiler has another subject and does not work here.

3. Add six variables and one secret to this repository. Copy the values from the `blasto-windows-signing` environment of the compiler, or find them in Azure:

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `AZURE_SIGNING_ENDPOINT` | Signing account → Overview → Account URI, for example `https://eus.codesigning.azure.net` |
| Variable | `AZURE_SIGNING_ACCOUNT` | Name of the signing account |
| Variable | `AZURE_CERTIFICATE_PROFILE` | Name of the certificate profile |
| Variable | `AZURE_CLIENT_ID` | Entra app → Overview → Application (client) ID |
| Variable | `AZURE_TENANT_ID` | Entra app → Overview → Directory (tenant) ID |
| Variable | `AZURE_SUBSCRIPTION_ID` | Signing account → Overview → Subscription ID |
| Secret | `AZURE_SIGNER_NAME` | The exact name in the certificate, without `CN=` |

The name in the certificate is public. Everyone who downloads the installer can read it, and for an individual profile it is a person's name and location.

`AADSTS70025` or a message about a missing federated identity means that step 2 is missing or the run was not on `main`. `No subscriptions found` or a refused signature means that the app lacks the role from step 1.

## Give the installers to customers

This repository is private. Customers cannot open its Actions artifacts or releases, so signed installers need a public place. Nothing publishes them automatically. **This download location does not exist yet.** The recommended setup is a separate Cloudflare R2 bucket at `downloads.blasto.dev`, linked from blasto.dev.

### Set it up once

1. In the Cloudflare account that has `blasto.dev`, open **R2** and create the bucket `blasto-downloads`. Use it only for public files. The app packages of Blasto Admin stay in their own private bucket.
2. In the bucket, open **Settings → Custom Domains → Add** and enter `downloads.blasto.dev`. Leave the public `r2.dev` address off.
3. Put the file `blasto-signing-key.asc` on blasto.dev, not in the bucket. Someone who could replace a download then could not replace the key as well.

### Publish a version

1. Test the signed packages on each system. Install them the way a customer would, after downloading them in a browser.
2. Put the `.dmg`, `.exe`, `.AppImage`, `.deb` and `.asc` files in one folder and upload them:

```sh
version=1.0.0
for file in Blasto-Stack-$version-*; do
  npx wrangler r2 object put "blasto-downloads/stack/$version/$file" --file "$file" --remote \
    --content-type application/octet-stream --cache-control "public, max-age=31536000, immutable"
done
```

3. Open one link in a private browser window, for example `https://downloads.blasto.dev/stack/1.0.0/<file name>`.
4. Link the files from a download page on blasto.dev, one button per system: Mac with Apple chip (`arm64`), Mac with Intel chip (`x64`), Windows and Linux. The page belongs to the website repository. The README and the installation guide can then point to it.

Never replace a file of a published version. Raise the version in `package.json` instead and keep the previous version available. To withdraw a version, remove its links first, then its files, and purge them from the Cloudflare cache.

### What becomes public

- Anyone can download and open the installer, including people without an account. It installs nothing until they sign in with a Blasto account that has a license.
- The packages contain the readable source code of the installer. They contain no credentials.

### Show Linux customers how to verify

```sh
curl -O https://blasto.dev/blasto-signing-key.asc
gpg --import blasto-signing-key.asc
gpg --verify Blasto-Stack-1.0.0-<type>.deb.asc Blasto-Stack-1.0.0-<type>.deb
```

The result must say `Good signature`. Show the fingerprint of the key on the download page, so customers can compare it.
