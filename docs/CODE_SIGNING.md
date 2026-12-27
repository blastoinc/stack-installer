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

This repository is private, so customers cannot open its GitHub Releases. Keep those releases as the internal record of what was built, signed and approved. Never put a GitHub token in a public link or in the app.

Customers download from a public Cloudflare R2 bucket. [blasto.dev/download](https://blasto.dev/download/) links to it.

| Part | Value |
| --- | --- |
| Bucket | `blasto-downloads`, used only for public files |
| Address | `https://downloads.blasto.dev`, connected as the bucket's custom domain |
| Current version | `/stack-installer/latest/` with `Blasto-Stack-mac-arm64.dmg`, `Blasto-Stack-mac-x64.dmg`, `Blasto-Stack-windows-x64.exe`, `Blasto-Stack-linux-x64.AppImage`, `Blasto-Stack-linux-x64.deb` |
| Every version | `/stack-installer/v1.0.0/Blasto-Stack-1.0.0-mac-arm64.dmg` and so on, with `SHA256SUMS` and the signatures |

The names under `latest/` stay the same for every version, so a new version needs no website change. Never rename them.

### Set up once

Create an R2 account token with **Object Read & Write** for the `blasto-downloads` bucket only. Store its two values in this repository as the secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. The Linux signing secrets must be set too.

### Create the draft

1. Run **Actions > Release** on the tag `v<version>`. Every platform must finish signed.
2. Run **Actions > Draft release** on `main` with the number at the end of that run's address. It checks the Linux signatures, writes and signs `SHA256SUMS` for every file, and saves a draft release. It refuses unsigned runs and versions that already have a release.
3. Install and test the packages from the draft, then publish the draft in GitHub. This is the approval.

### Publish a version

Run **Actions > Publish download** on `main` and enter the version, such as `1.0.0`. The workflow:

1. Downloads the files of the published release. It refuses a draft.
2. Checks the signature of `SHA256SUMS` against `LINUX_GPG_FINGERPRINT` and every file against `SHA256SUMS`.
3. Uploads the version to its own folder. A published version is never replaced with other files.
4. Points the names under `latest/` to this version, checks that the public address serves them, and leaves `SHA256SUMS` next to them.

To go back, run the workflow again with the earlier version. Correct a faulty release with a higher version. To withdraw a version, go back first, then delete its folder and purge it from the Cloudflare cache.

The app does not update itself. `.blockmap` and `latest*.yml` files are not uploaded.

The app packages (`.tgz`) stay in the private storage of Blasto Admin.

### What becomes public

- Anyone can download and open the installer, including people without an account. It installs nothing until they sign in with a Blasto account that has a license.
- The packages contain compiled, minified code and no credentials.

### Show Linux customers how to verify

```sh
curl -O https://blasto.dev/blasto-release-key.asc
gpg --import blasto-release-key.asc
gpg --fingerprint
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
gpg --verify Blasto-Stack-1.0.0-linux-amd64.deb.asc Blasto-Stack-1.0.0-linux-amd64.deb
```

The result must say `Good signature`. Compare the fingerprint with the one on the download page, so customers can confirm it is the Blasto key.
