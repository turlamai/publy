# Publy distribution without npm Registry

**CLI distribution status:** [Publy CLI 1.1.0](https://publy.jrtx.site/start.html#agent-cli) is available for Apple silicon Macs, Windows x64 and Linux x64. CI artifacts are for testing. Publy does not publish new CLI packages to the npm Registry.

## Policy

Customers should download platform-specific executables or installers from an audited GitHub Release without registering for npm, installing pnpm, or building from source. Obsidian distribution uses the official Community Directory and corresponding GitHub Release assets; this is separate from npm. Existing npm tags are historical and are not a recommended installation path. The development workspace still uses pnpm to build the current TypeScript renderer/server/plugin; that does not imply future npm publishing.

## Racket native feasibility probe

The read-only source `racket/publy-cli-prototype.rkt` currently supports `version` and `doctor` only. `doctor` inspects a local Publy CLI config shape; it never sends network traffic or prints API keys, account credentials, or raw config values. These commands are **not** the existing `publy render`, `card` or `publish` commands. Do not rename the probe to the production CLI or publish it as a full release.

On a development machine with Racket installed:

```sh
raco test racket/publy-cli-prototype-test.rkt
raco exe -o publy-racket-probe racket/publy-cli-prototype.rkt
mkdir -p dist
raco distribute dist/publy-racket-probe publy-racket-probe
```

On Windows, the executable is named `publy-racket-probe.exe`. The distribution is an **entire directory** with dependencies: the CLI is in `bin/` on Linux/macOS and at the directory root on Windows. A bare executable from a build workstation may not be portable.

The GitHub Actions workflow [racket-probe.yml](../.github/workflows/racket-probe.yml) builds/test-packages the probe on Windows/macOS/Linux and uploads temporary **CI artifacts**, not signed public GitHub Releases. CI success on its runner is not clean-user-machine acceptance.

## No-npm Node packaging probe — 2026-11-03

On macOS 26.6.2 arm64, a local candidate was built with Node 26.12.0 and
pnpm 11.8.0 using `pnpm --filter @publy/cli --prod deploy --legacy`.
The deployed CLI was run using the official Node **22.23.4** macOS arm64
binary with an empty temporary home and a system-only PATH: `capabilities
--json` and offline card `preview --json` completed, and preview reported
`networkUsed:false` and `submitted:false`. One deploy-generated symlink
pointed back into the source checkout; the probe removed that link and
repeated the preview successfully. The dependency folder was approximately
101 MiB and the Node executable 116 MiB before compression.

The internal script `scripts/build-portable-probe.mjs` now reproduces
this packaging approach using a supplied matching Node binary and its licence.
It refuses to overwrite an existing output directory, removes only pnpm workspace-index links pointing to known source packages and
rejects other links escaping the package.
The launcher, capability query, card preview and a Markdown article with
Chinese paths, local image and formula were exercised with an empty home and a
system-only PATH. The article source hash remained unchanged. The runtime must be authenticated and supplied
by the build operator; the script does not authenticate it. The developer
workflow `portable-probe.yml` exercises the candidate on Linux, macOS and
Windows CI; only an actual passing run is evidence. The revised PowerShell launcher and metacharacter-path test passed on Windows CI;
the Linux and macOS portable probes also passed on integration commit
`7b9df13`. A Windows VM later showed that the PowerShell launcher is blocked
by the default execution policy. A native console launcher was then tested in
an isolated Windows 11 ARM64 virtual machine using the x64 Node 22.23.4 runtime:
an article with a local image and formula passed offline check and preview,
including a source filename with Chinese characters and `&`; source bytes were
unchanged. Argument forwarding and exit status were also tested. The Node
archive matched the official HTTPS checksum manifest, whose signature was not
independently verified. This is a development probe, not a signed installer,
and does not establish clean-machine installation, upgrade or uninstall.

The downloaded archive's SHA-256 matched Node's HTTPS checksum manifest:
`037650d0839f457747396f052073fb48333d31bf5abd3c98b74da20d89ebb1ad`.
The signed manifest was not independently verified. This is a local developer
probe, not a reproducible installer or a release asset. A real package must
eliminate external symlinks by construction, authenticate the runtime,
include all required licences, test article/media/math/cards and failure
paths without source/developer dependencies, and be verified on clean target
machines including install, update, rollback and uninstall. Clean-machine
Windows/Linux and x64 acceptance, executable signing and notarization remain untested.

## Portable CLI archive candidate

The [portable CLI workflow](../.github/workflows/portable-probe.yml) builds candidate archives and tests the extracted files. It uses a supplied platform-matched Node runtime and its license. Archive layout uses the repository's lockfile to deploy production dependencies into a hoisted tree and rejects symlinks in the packaged app. The workflow uploads a ZIP for Windows and a compressed tar archive for macOS and Linux.

The archive includes the launcher, bundled Node runtime, built-in rendering assets, licenses and the `skills/publy-publish` directory. Keep the extracted tree together. In the intended customer flow, the agent uses the launcher by absolute path or finds it on PATH, and loads the included skill through its normal local skill mechanism. The first-run check recreates that package layout without Node on PATH, previews a Chinese Markdown article with a formula and local cover, saves a synthetic key, and queries a simulated draft whose delivery response was lost. The workflow checks cards and images separately. No live WeChat service is used.

Before publication, record the runtime origin, source commit and hashes of the final archives. Verify Developer ID and Apple notarization on the macOS deliverable. Windows uses a self-signed Authenticode launcher and relies on signed GitHub build provenance for independent verification of the archive; customers do not need to install the signing certificate. Linux uses signed GitHub build provenance. Verify the downloaded archive using `gh attestation verify ARCHIVE --repo turlamai/publy --signer-workflow turlamai/publy/.github/workflows/portable-probe.yml --source-ref refs/heads/main` and compare it with the published checksum. Re-run the first-use test with those exact bytes on clean target environments and compare the files served by the release with the accepted digests before adding the download to the website.

On macOS, build with `--layout archive` and use `scripts/sign-portable-macos.sh <staged-cli-directory> <new-package.dmg>`. Configure the Developer ID Application identity and the Apple notarization profile through `PUBLY_MAC_SIGN_IDENTITY`, `PUBLY_MAC_NOTARY_PROFILE` and, when the profile is on a separate keychain, `PUBLY_MAC_NOTARY_KEYCHAIN`. The script signs embedded native code, checks first use with the signed runtime, then submits, staples and assesses the disk image. Mount and test the returned image on the clean target.

## Gate before a full Racket migration

Compare the native probe to a no-npm packaged version of the existing CLI, then verify strict compatibility on synthetic markdown/WeChat HTML, code/math, fonts, image cards, attachment references, `--json`, exit codes and network failure/idempotency semantics. Measure archive size, startup time, memory, install/update/uninstall, native OS warnings and licenses. Only migrate the renderer/server incrementally if those tests prove a net user benefit.

Obsidian must continue shipping compliant JavaScript (`main.js`) through its three-file directory installer; the end user must not need Racket to preview notes. Payments belong to Commerce and rights to Permit; do not rebuild the payment system during a language migration.

Tracking: [Racket/distribution experiment #18](https://github.com/turlamai/publy/issues/18), [Obsidian installer gate #12](https://github.com/turlamai/publy/issues/12), [Commerce migration #17](https://github.com/turlamai/publy/issues/17).
