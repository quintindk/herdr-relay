# Release procedure

Relay packages are distributed through GitHub Releases, not npm. Publication
requires an explicit instruction from the owner. It does not upgrade any host.

## Verify the package

1. Keep the root and plugin versions, both lockfiles, Herdr metadata and
   `docs/release-VERSION.md` in sync. Run `node scripts/check-release.mjs`.
2. Run `npm run check`, `umask 022 && node --test --test-concurrency=1 test/*.test.mjs`
   and `npm run test:v2`. CI also runs isolated receiver and headless smokes.
3. Commit reviewed source and notes before running release verification. Use a new
   output directory outside the checkout and the exact OpenCode 2.5.1 binary:

   ```sh
   VERSION=$(node -p 'require("./package.json").version')
   RELAY_V2_BINARY="$(command -v opencode2)" \
     node scripts/verify-package.mjs --release --output "/tmp/opencode/release-$VERSION"
   ```

The verifier checks tarball contents, installs production dependencies in a clean
consumer directory and exercises the candidate installer. It runs the native
lifecycle and Inbox keyboard checks, verifies SQLite upgrade backups, and checks
OpenCode 2.5.1 plugin loading, sidebar and enrolment, the command-line bridge, the
owner message tool and task attachments. It requires a zero-vulnerability
production audit. It does not use a live Relay node or Herdr session, and no longer
downloads historic 0.2.x releases to run upgrade fixtures.

Omit `--release` to test a working tree. `--skip-audit` is an offline package
preflight and cannot be used with `--release`. Neither mode produces publication
approval. An unavailable registry audit fails release verification.

The output contains `herdr-relay-VERSION.tgz`, `SHA256SUMS` and
`herdr-relay-VERSION.tgz.verification.json`. The report records version, source
commit, tree cleanliness, audit findings and installed-package checks. The
verifier refuses to overwrite a tarball with different bytes. Checksums verify
byte integrity, not a signing-key attestation.

## Tag and publish

Once the owner authorises publication, push the reviewed commit and wait for CI.
Push an annotated `vVERSION` tag pointing to that commit. The release workflow
verifies the exact tag, commit, package checksum, audit and installed checks before
publishing all three assets with the versioned release notes. Stable releases
become latest. Prereleases do not replace the stable selection.

Do not replace an existing release or reuse its version for different bytes.
After publication, verify the downloaded tarball against `SHA256SUMS` and check
its verification report. See [installation](installation-and-onboarding.md) for
a new host and [service upgrades](service-upgrades.md) for an existing host.
