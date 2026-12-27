# Sign and distribute the installers

Pull request and branch CI builds stay unsigned and need no credentials. A signed installer build, a `v*` tag release and every stack package release fail when a signing setting is missing. They never upload unsigned files under a signed name.

| System | What is signed | How |
| --- | --- | --- |
| Mac | The app, with a Developer ID Application certificate, hardened runtime and a secure timestamp. Apple then notarizes it with `notarytool`. The ticket is stapled to the `.app` and the `.dmg`, and the ZIP is rebuilt from the stapled app. | GitHub Actions |
| Linux | The `.AppImage`, `.deb` and stack `.tgz` bundles, each with a separate GPG signature (`.asc`), plus `SHA256SUMS` | GitHub Actions |
| Windows | The app and helper `.exe` files, then the NSIS installer | Azure Artifact Signing |

## Build signed packages

1. Finish the setup below for each system you want to sign.
2. Open **Actions → CI → Run workflow**, select `main` and start it. **Sign the packages** is on by default. GitHub shows this form once the workflow is on `main`. On the command line: `gh workflow run ci.yml --ref main -f sign=true`.
3. Download the `Blasto-Stack-signed-<system>` artifacts from the finished run.

Pushing a tag starts nothing. After pushing a `v*` tag, run the Release workflow on it with `gh workflow run release.yml --ref v1.0.0`; it always signs. The tag must match the version in `package.json`. CI runs with signing off stay unsigned.

If a setting is missing, the job for that system fails and names it. It uploads nothing, so an unsigned package never appears under a signed name. The other systems continue. The jobs also check the finished signatures before the upload. A signed run publishes nothing.

The **Build stack packages** workflow always signs the `.tgz` bundles. If a Linux signing setting is missing, that workflow fails before it builds.

## Where the settings go

Open **Settings → Secrets and variables → Actions** in this repository. Add the names below under **Secrets** or **Variables** as listed. GitHub offers environments for private repositories only on paid plans, so these are repository settings. Everyone with write access to this repository can use them in a workflow. Keep that group small.

The commands below use the [GitHub CLI](https://cli.github.com/) from a checkout of this repository. They keep keys out of the shell history.

## Mac: Developer ID and notarization

You need a paid [Apple Developer Program](https://developer.apple.com/programs/) membership. Only its Account Holder can create the certificate.

1. On a Mac, open **Xcode → Settings → Accounts**, select the team and choose **Manage Certificates → + → Developer ID Application**.
2. In **Keychain Access → My Certificates**, select **Developer ID Application: ...**. Check that a private key is listed below it. Choose **File → Export Items**, save it as `certificate.p12` and set a strong password.
3. As an admin, open [App Store Connect → Users and Access → Integrations](https://appstoreconnect.apple.com/access/integrations/api) and create a **Team Key** with the **Developer** role. Download the `.p8` file. Apple lets you download it only once.
4. Copy the **Key ID** and the **Issuer ID** from that page. Find the **Team ID** under [Membership details](https://developer.apple.com/account#MembershipDetailsCard).
5. Save the six settings:

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `MACOS_CERTIFICATE_P12` | `certificate.p12` as Base64 |
| Secret | `MACOS_CERTIFICATE_PASSWORD` | The password of `certificate.p12` |
| Secret | `APPLE_API_KEY_P8` | The full text of the `.p8` file |
| Variable | `APPLE_API_KEY_ID` | Key ID |
| Variable | `APPLE_API_ISSUER_ID` | Issuer ID |
| Variable | `APPLE_TEAM_ID` | The 10-character Team ID |

```sh
base64 -i certificate.p12 | gh secret set MACOS_CERTIFICATE_P12
gh secret set MACOS_CERTIFICATE_PASSWORD
gh secret set APPLE_API_KEY_P8 < AuthKey_YOUR_KEY_ID.p8
gh variable set APPLE_API_KEY_ID --body "YOUR_KEY_ID"
gh variable set APPLE_API_ISSUER_ID --body "YOUR_ISSUER_ID"
gh variable set APPLE_TEAM_ID --body "YOUR_TEAM_ID"
```

Each command without a file asks for the value. Then move `certificate.p12` and the `.p8` file to a safe place outside the repository.

The signed job retries the Mac build up to three times when Apple's timestamp server does not answer. After stapling it extracts the rebuilt ZIP, logs the contents and checks that the archive contains the app. It then checks `codesign --verify --deep --strict`, `xcrun stapler validate` on the `.app` and the `.dmg`, and `spctl --assess`.

## Linux: GPG key

1. Create a key that is used only for these packages. Choose a strong passphrase when asked.

```sh
gpg --quick-generate-key "Blasto Inc <support@blasto.dev>" ed25519 sign 3y
gpg --fingerprint support@blasto.dev
```

2. Save the three settings. Use the full 40-character fingerprint, with no spaces.

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `LINUX_GPG_PRIVATE_KEY` | The private key, including the `BEGIN` and `END` lines |
| Secret | `LINUX_GPG_PASSPHRASE` | Its passphrase |
| Variable | `LINUX_GPG_FINGERPRINT` | The full fingerprint of the signing key |

```sh
gpg --armor --export-secret-keys support@blasto.dev | gh secret set LINUX_GPG_PRIVATE_KEY
gh secret set LINUX_GPG_PASSPHRASE
gh variable set LINUX_GPG_FINGERPRINT --body "PASTE_THE_FINGERPRINT"
```

3. Keep an offline copy of the private key, the passphrase and the revocation certificate that GPG created. Extend the key before it expires and save the secret again.

The signed artifact also contains the public key as `blasto-release-key.asc`, `SHA256SUMS` and `SHA256SUMS.asc`. Customers need the public key and the published fingerprint to verify a package. Linux does not check these signatures by itself. The build refuses a private key whose fingerprint does not match `LINUX_GPG_FINGERPRINT`.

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

3. Tagged releases need their own credential. Before pushing a tag, add one with the same issuer and audience and a subject ending in that exact tag, for example `repo:blastoinc@372207722/stack-installer@1508549832:ref:refs/tags/v1.0.0`. To cover version tags, use a [flexible credential](https://learn.microsoft.com/entra/workload-id/workload-identities-flexible-federated-identity-credentials) with this expression:

```text
claims['sub'] matches 'repo:blastoinc@372207722/stack-installer@1508549832:ref:refs/tags/v*' and claims['repository_id'] eq '1508549832'
```

4. Add six variables to this repository. Copy the values from the compiler setup, or find them in Azure. `AZURE_SIGNER_NAME` is optional:

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `AZURE_CLIENT_ID` | Entra app → Overview → Application (client) ID |
| Variable | `AZURE_TENANT_ID` | Entra app → Overview → Directory (tenant) ID |
| Variable | `AZURE_SUBSCRIPTION_ID` | Signing account → Overview → Subscription ID |
| Variable | `AZURE_SIGNING_ENDPOINT` | Signing account → Overview → Account URI, for example `https://eus.codesigning.azure.net` |
| Variable | `AZURE_SIGNING_ACCOUNT` | Name of the signing account |
| Variable | `AZURE_CERTIFICATE_PROFILE` | Name of the certificate profile |
| Secret | `AZURE_SIGNER_NAME` | Optional. The exact name in the certificate, without `CN=` |

The job signs with `azure/login` and `azure/artifact-signing-action`, SHA256 file digest, RFC3161 timestamp from `http://timestamp.acs.microsoft.com` and SHA256 timestamp digest. It signs the app and helper `.exe` files first, then the installer. `Get-AuthenticodeSignature` must report `Status` `Valid` and a timestamp. If `AZURE_SIGNER_NAME` is set, the publisher must match it exactly. If it is unset, the publisher must be present.

The name in the certificate is public. Everyone who downloads the installer can read it, and for an individual profile it is a person's name and location.

`AADSTS70025` or a message about a missing federated identity means that step 2 or 3 is missing or the run was not on `main` or a matching `v*` tag. `No subscriptions found` or a refused signature means that the app lacks the role from step 1.

## Give the installers to customers

This repository is private. Customers cannot open its Actions artifacts or releases, so signed installers need a public place. Nothing publishes them automatically. **This download location does not exist yet.** The recommended setup is a separate Cloudflare R2 bucket at `downloads.blasto.dev`, linked from blasto.dev.

### Set it up once

1. In the Cloudflare account that has `blasto.dev`, open **R2** and create the bucket `blasto-downloads`. Use it only for public files. The app packages of Blasto Admin stay in their own private bucket.
2. In the bucket, open **Settings → Custom Domains → Add** and enter `downloads.blasto.dev`. Leave the public `r2.dev` address off.
3. Put the file `blasto-release-key.asc` on blasto.dev, not in the bucket. Someone who could replace a download then could not replace the key as well. Publish the fingerprint of `LINUX_GPG_FINGERPRINT` on the same page.

### Publish a version

1. Test the signed packages on each system. Install them the way a customer would, after downloading them in a browser.
2. Put the `.dmg`, `.exe`, `.AppImage`, `.deb`, `.tgz`, `.asc`, `SHA256SUMS` and `SHA256SUMS.asc` files in one folder and upload them:

```sh
version=1.0.0
for file in Blasto-Stack-$version-* SHA256SUMS SHA256SUMS.asc blasto-*.tgz blasto-*.tgz.asc; do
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
curl -O https://blasto.dev/blasto-release-key.asc
gpg --import blasto-release-key.asc
gpg --fingerprint
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
gpg --verify Blasto-Stack-1.0.0-<type>.deb.asc Blasto-Stack-1.0.0-<type>.deb
```

The result must say `Good signature`. Compare the fingerprint with the one on the download page, so customers can confirm it is the Blasto key.
