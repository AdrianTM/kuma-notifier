# Mozilla Add-ons submission

Version: **0.2.0**. Extension ID: **kuma-notifier@adriantm**. Keep this ID for future updates.

## Release files

Follow the [browser test setup](README.md#development) and start geckodriver on port 4450 before running these commands.

```sh
npm ci
npm test
npm run package
npm run lint:extension
npm run source:firefox
python3 scripts/firefox-smoke.py
npm run smoke:chrome
```

| File | Purpose |
| --- | --- |
| `artifacts/kuma_notifier-0.2.0.zip` | Installable Firefox extension upload |
| `artifacts/kuma-notifier-0.2.0-source.zip` | Separate source archive for Mozilla reviewers |
| `public/icons/icon-128.png` | Listing icon |
| `artifacts/mozilla/01-monitor-list.png` | Main monitor list screenshot (synthetic data) |
| `artifacts/mozilla/02-problems-filter.png` | Problems filter screenshot (synthetic data) |
| `artifacts/mozilla/03-settings.png` | Settings screenshot |

The source ZIP uses an explicit allowlist and excludes dependencies, build output, browser profiles, Git metadata, and credentials. It includes BUILD-FIREFOX.md with the actual build environment and reproduction commands. A clean source extraction must produce files identical to the extension ZIP.

To recreate the screenshots, start geckodriver with `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 geckodriver --port 4450`, then run `python3 scripts/capture-store.py` after packaging. Only synthetic monitor data is used; no live Kuma server is contacted.

## Listing

- **Name:** Kuma Notifier
- **Suggested slug:** kuma-notifier
- **Summary:** Monitor Uptime Kuma from your toolbar with down counts, a searchable monitor list, and optional outage and recovery alerts.
- **Description:** [docs/mozilla/description.txt](docs/mozilla/description.txt)
- **License:** MIT
- **Categories:** Alerts & Updates; Web Development
- **Platforms:** Desktop Firefox on Linux, macOS, Windows. Do not select Android for this release.
- **Homepage:** https://github.com/AdrianTM/kuma-notifier
- **Support:** https://github.com/AdrianTM/kuma-notifier/issues
- **Privacy policy:** [PRIVACY.md](PRIVACY.md), also uploaded as AMO privacy-policy text.
- **Reviewer notes:** [docs/mozilla/reviewer-notes.txt](docs/mozilla/reviewer-notes.txt)
- **Release notes:** See `version.release_notes` in [docs/mozilla/metadata.json](docs/mozilla/metadata.json).

No paid service is required. Users need access to a Kuma instance or published status page. This is an independent project, not an official Kuma extension.

## Data disclosure and validation

Firefox's manifest declares no required data transmission and optional `authenticationInfo`. Account connections request that consent before sending credentials, and revocation blocks subsequent account checks and clears the token. Status-page mode does not request it. Do not describe the entire extension as transmitting no data: account credentials go directly to the user-selected Kuma server. The policy also discloses ordinary network metadata and OS desktop notifications.

Remote hosts require HTTPS; HTTP is limited to loopback. Browser permissions remain optional per host. The release contains unmodified npm dependency sources and their licenses.

The validator reports one known `DANGEROUS_EVAL` warning in engine.io-client's unreachable legacy global-object fallback. Both supported browser environments provide `self`, so the fallback is never executed. CSP does not allow unsafe-eval. This is explained to reviewers rather than hidden by suppressing warnings or modifying the library. Any new warning or error needs investigation before release.

## Submit

The official `web-ext sign` command supports new AMO listings as well as updates. With `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET` exported in the publishing shell:

```sh
./node_modules/.bin/web-ext sign --source-dir dist/firefox --channel listed \
  --amo-metadata docs/mozilla/metadata.json \
  --upload-source-code artifacts/kuma-notifier-0.2.0-source.zip \
  --artifacts-dir artifacts/mozilla/0.2.0 --approval-timeout 0
```

The metadata keeps the existing listing enabled. Version 0.2.0 updates the existing 0.1.2 listing and retains its icon and gallery. Sync the revised privacy policy separately through the AMO developer dashboard or the add-on’s `eula_policy/` endpoint. Use a higher version for subsequent package uploads. Keep the existing listing enabled. With `--approval-timeout 0`, the command returns after submission. Mozilla still reviews the update. Do not repeat an upload after a timeout without checking whether AMO already accepted the version.

AMO tracks the listing and version's `is_disabled` flags separately. Check both when completing a submission; enabling the listing alone can leave its version disabled. Verify the resulting review/publication status before announcing availability. Screenshot captions require a separate JSON update after the multipart image upload. Respect the API's `Retry-After` response and avoid repeating successful edits, since both media and metadata changes count toward the account's submission limits.

Alternatively, open the [existing listing](https://addons.mozilla.org/en-US/developers/addon/kuma-notifier/versions), select **Upload a New Version**, and upload the Firefox ZIP plus source ZIP. Use the listing fields and reviewer notes above. Keep credentials outside the repository; never include them in command arguments, logs, or archives.

## Official references

- https://extensionworkshop.com/documentation/publish/submitting-an-add-on/
- https://extensionworkshop.com/documentation/publish/source-code-submission/
- https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/
- https://extensionworkshop.com/documentation/publish/add-on-policies/
- https://addons-server.readthedocs.io/en/latest/topics/api/addons.html
