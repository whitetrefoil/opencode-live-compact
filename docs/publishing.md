# Publish a new version

> **Note — historical reference only for this fork.** This guide preserves the manual npm publishing flow of the upstream `Haoming9527/opencode-live-compact` repository (v0.2.0 era) and is kept only as a historical record.
>
> **This fork (`whitetrefoil/opencode-live-compact`) currently does not publish its own npm package.** The `opencode-live-compact` package on npm was published by upstream and does not contain this fork's latest source changes. Do not run `npm version` or `npm publish` for this fork by following this guide as-is.
>
> If a future decision is made to publish, first settle the package name / ownership strategy (for example a scoped package name, or authorization to use the existing name) and synchronize `package.json` with this process. At minimum, the text below is outdated and must be corrected at the same time:
>
> - **Host gate:** Step 2 says integration tests only need OpenCode 2.2.6. The current gate accepts **OpenCode 2.2.6 and 2.6.7** (defined in `benchmarks/runner/opencode.ts`), and `ROADMAP.md` requires running `npm run test:compatibility` before an external release (not listed in the checklist below).
> - **Git and release close-out:** The original flow runs `npm version ... --no-git-tag-version` but omits committing the version change, tagging, creating a GitHub Release, and maintaining release notes (this repository currently has no `CHANGELOG` file).
> - **Example version:** Step 4's `0.1.1` is an upstream historical example; the current `package.json` version is `0.2.0` (and this fork has not published that version to npm).

This guide covers releases of [opencode-live-compact](https://www.npmjs.com/package/opencode-live-compact). Run commands from this repository's root with Node.js 22.18 or newer.

## 1. Choose an unused version

npm cannot overwrite a published version. Check existing versions before preparing the next patch:

```sh
npm view opencode-live-compact versions --json
npm version patch --no-git-tag-version
```

This increments the patch version in both `package.json` and `package-lock.json` without creating a Git commit or tag. Review both files before publishing.

## 2. Check the release

```sh
npm ci
npm run typecheck
npm test
npm run test:integration
npm pack --dry-run
```

Integration tests require stock OpenCode **2.2.6** and use a local provider with no paid model calls. *(Outdated for this fork — see the note at the top: the current gate accepts 2.2.6 and 2.6.7 and adds `npm run test:compatibility`.)* Check that the package contains compiled `dist/`, the license, READMEs, and selected documentation. Credentials and benchmark artifacts stay outside the package.

## 3. Publish

```sh
npm login --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/
npm publish --access public --registry=https://registry.npmjs.org/
```

Complete npm's browser sign-in and any requested two-factor verification. Publishing builds the plugin through the `prepack` script and uploads the new version.

## 4. Verify the published version

For the 0.1.1 example:

```sh
npm view opencode-live-compact@0.1.1 version dist.integrity
opencode plugin add opencode-live-compact@0.1.1
```

Use the actual release version in these commands. Restart OpenCode and verify the installed plugin. The `plugin add` command installs into OpenCode's global configuration.

[npm version command](https://docs.npmjs.com/cli/v11/commands/npm-version/) · [npm publishing guide](https://docs.npmjs.com/cli/v11/commands/npm-publish/) · [OpenCode plugin installation](https://opencode.ai/docs/plugins#manage)
