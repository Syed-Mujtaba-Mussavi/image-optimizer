# Secure Sharp Floor Migration (v0.4.0+)

> **Breaking Floor (`0.4.0+`, retained in `0.5.0`):** The owner selected `0.4.0` for this **breaking** dependency and runtime floor bump—not `v0.3.1` (PR5 retains the existing floors). `0.5.0` retains the same floor as prior release `0.4.0`: it drops Node.js `<20.9.0` and `sharp <0.35.6`, and requires a Sharp-supported native platform. **Do not publish under an existing version.**

## Status

- **Historical floor (`0.3.0` / PR5):** Allowed `engines.node` `^18.17.0 || ^20.3.0 || >=21.0.0`, `peerDependencies.sharp` `>=0.33`, and `devDependencies.sharp` `^0.33.5`, which permitted `sharp@0.33.5` and its high-severity advisories:
  - <https://github.com/advisories/GHSA-f88m-g3jw-g9cj>
  - <https://github.com/advisories/GHSA-rgj7-g3m4-5g8c>
  - <https://github.com/advisories/GHSA-wq5f-xc86-pv6w>
- **Target floor (`0.4.0+` / `0.5.0`):** Applies to prior release `0.4.0` and `0.5.0` (test via local pack before publishing; install `@0.5.0` once registry availability is verified). Upgrading `sharp` addresses the listed `0.33.5` advisories but does not guarantee universal safety across all inputs or environments.

## Breaking Floor Changes

| Field | Existing Floor (`0.3.0` / PR5) | `0.4.0+` Breaking Floor (`0.5.0`) |
| --- | --- | --- |
| `version` | `0.3.0` | `0.5.0` (prior `0.4.0` introduced this floor) |
| `engines.node` | `^18.17.0 \|\| ^20.3.0 \|\| >=21.0.0` | `>=20.9.0` |
| `peerDependencies.sharp` | `>=0.33` | `>=0.35.6` (with Sharp native platform support) |
| `devDependencies.sharp` | `^0.33.5` | `0.35.6` |

## Consumer Upgrade Steps

For `0.5.0` (install `@0.5.0` once registry availability is verified, or pack locally before publishing; prior release `0.4.0` is WebP-only):

1. Ensure Node.js is `>=20.9.0` on a Sharp-supported native platform.
2. Upgrade `sharp` to `>=0.35.6` (exact modern pin `0.35.6`) and `image-optimizer-ssim` to `0.5.0`:
   ```bash
   npm install image-optimizer-ssim@0.5.0 sharp@0.35.6
   ```
3. Verify your lockfile resolves `sharp` to `0.35.6` or newer.

## Verification

### Historical `0.4.0` Proposal Checks (Prior Head)

Verified during the historical `0.4.0` proposal checks (these are historical checks prior to `0.5.0`):

- Local (**Node.js 24.11** with **`sharp@0.35.6`**): `npm ci` — passed; `npm test` — `18/18` passed
- Hosted CI (prior head): `14/14` passed
- `npm run test:pack` — passed (API and CLI)
- `npm audit` — `0` vulnerabilities

### Pending / Not Verified

- **CI modern matrix is pending.**
- Local verification on Node.js 24.11 does **not** verify all supported Node.js versions (`>=20.9.0`) or all operating systems. Run the modern CI matrix before publishing the owner-selected breaking release.
