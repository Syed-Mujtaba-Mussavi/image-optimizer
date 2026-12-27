# Secure Sharp Floor Migration (v0.4.0)

> **Breaking Release (`0.4.0` candidate pending publication):** The owner selected `0.4.0` for this **breaking** dependency and runtime floor bump—not `v0.3.1` (PR5 retains the existing floors). It drops Node.js `<20.9.0` and `sharp <0.35.6`, and requires a Sharp-supported native platform. **Do not publish under an existing version.**

## Status

- **Existing floor (`0.3.0` / PR5):** Allows `engines.node` `^18.17.0 || ^20.3.0 || >=21.0.0`, `peerDependencies.sharp` `>=0.33`, and `devDependencies.sharp` `^0.33.5`, which permits `sharp@0.33.5` and its high-severity advisories:
  - <https://github.com/advisories/GHSA-f88m-g3jw-g9cj>
  - <https://github.com/advisories/GHSA-rgj7-g3m4-5g8c>
  - <https://github.com/advisories/GHSA-wq5f-xc86-pv6w>
- **Target release:** `0.4.0` (candidate pending publication). Upgrading `sharp` addresses the listed `0.33.5` advisories but does not guarantee universal safety across all inputs or environments.

## Breaking Floor Changes

| Field | Existing Floor (`0.3.0` / PR5) | `0.4.0` Breaking Floor |
| --- | --- | --- |
| `version` | `0.3.0` | `0.4.0` (candidate pending publication) |
| `engines.node` | `^18.17.0 \|\| ^20.3.0 \|\| >=21.0.0` | `>=20.9.0` |
| `peerDependencies.sharp` | `>=0.33` | `>=0.35.6` (with Sharp native platform support) |
| `devDependencies.sharp` | `^0.33.5` | `0.35.6` |

## Consumer Upgrade Steps

Once `0.4.0` is published (pack locally before publish to test):

1. Ensure Node.js is `>=20.9.0` on a Sharp-supported native platform.
2. Upgrade `sharp` to `>=0.35.6` (exact modern pin `0.35.6`) and `image-optimizer-ssim` to `0.4.0`:
   ```bash
   npm install image-optimizer-ssim@0.4.0 sharp@0.35.6
   ```
3. Verify your lockfile resolves `sharp` to `0.35.6` or newer.

## Verification

### Actual Prior Proposal Checks (Not Final `0.4.0` Release Tests)

Verified during the prior proposal checks (these are prior checks, not final `0.4.0` release tests; final `0.4.0` release CI is pending):

- Local (**Node.js 24.11** with **`sharp@0.35.6`**): `npm ci` — passed; `npm test` — `18/18` passed
- Hosted CI (prior head): `14/14` passed
- `npm run test:pack` — passed (API and CLI)
- `npm audit` — `0` vulnerabilities

### Pending / Not Verified

- **CI modern matrix is pending.**
- Local verification on Node.js 24.11 does **not** verify all supported Node.js versions (`>=20.9.0`) or all operating systems. Run the modern CI matrix before publishing the owner-selected breaking release.
