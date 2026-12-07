# Pallasite

Free cosmic arcade Asteroids with Nostr leaderboards, replays, zaps, and kiosk-friendly controller flows.

Default public screen: <https://pallasite.app/?p1>

Normal player menu: <https://pallasite.app/?menu=1>

## Run Locally

```bash
pnpm install
pnpm dev
```

The Vite dev server runs on port `5180` and proxies `/api/*` to a local faucet on `127.0.0.1:8787`.

## Verify

```bash
pnpm run check:signet-login
pnpm test
pnpm test:quality
pnpm test:presentation
pnpm test:menus
pnpm test:coop-campaign --forge
pnpm build
pnpm test:arcade
pnpm test:sign-queue
pnpm test:score-recovery
```

To exercise four-player rollback in Chrome with GPU acceleration, run:

```bash
pnpm test:deathmatch:soak --browser=4 --broker=4 --browserDuration=14000 --delay=35 --jitter=40 --loss=2 --rollback=1 --minSimHz=45 --gpu
```

The local broker delays forwarded inputs by 35 ms plus up to 40 ms of jitter
and discards 2% of eligible first forwards. Run on an otherwise quiet machine.
The soak checks combat, simulation rate and agreement on shared confirmed
frames. It reports rollback time and remote corrections in world pixels.

The production smoke check exercises the deployed game and relay with four
browser clients.

```bash
pnpm check:prod:multiplayer --only=allhuman4,rollback4 --browserDuration=12000
```

This exercises lockstep and opt-in rollback. The rollback check compares
confirmed simulation hashes across all four pilots.

`pnpm build` typechecks and emits the static app into `dist/`. It uses the committed Signet Login bundle by default; set `SIGNET_LOGIN_SYNC_LOCAL=1 pnpm build` only when intentionally testing a sibling Signet Login build.

`pnpm test:arcade` uses that production build to check a signed arcade launch
through real first-install and update service-worker lifecycles. The booth uses
the supplied account for player one; other pilots and ordinary walk-up visitors
still choose their own identities. Worker updates offer an explicit arcade
relaunch while that temporary signing connection is active.

Graphics use the Blender Ultra presentation across the game, with automatic performance scaling. Settings → PERFORMANCE offers Ultra, Balanced and Low budgets; phones and lighter budgets use baked 3D art. Classic remains selectable. Rounded powerups, smooth warp arrival, material-specific dust and collectible mineral shards share the new presentation. Drift after wave 25 cycles through three new vistas and bounded difficulty with regular recovery waves. Open `?graphicsReview=1` for unranked before/after practice across all 25 campaign levels and Drift waves 26–31. See [the Ultra art and verification notes](tools/graphics-lab/README.md) and [the earlier graphics and playability review](docs/graphics-and-playability-review.md) for pipeline details and device-testing limits.

## Deploy

Pushes to `main` run `.github/workflows/deploy.yml`: install, Signet bundle drift check, harness tests, build, then rsync `dist/` to the configured Hetzner static-app path.

Required GitHub secrets:

- `HETZNER_SSH_KEY`
- `HETZNER_HOST`
- `HETZNER_USER`
- `HETZNER_PATH`

Manual fallback deploy is `.github/workflows/release-static.yml`, which runs the same checks and rsync path.

## Payouts ended

Sats payouts ended on 23 October 2026. The faucet is switched off and its `/api` answers 410, so the game has no claim, withdraw or balance flow. The in-game sats counter and the x2 SATS pickup remain as score mechanics only and carry no cash value. Scores, waves and Nostr leaderboards are unchanged.

## Donations

Pallasite accepts Lightning and on-chain Bitcoin donations:

- Lightning address: `profusemeat89@walletofsatoshi.com`
- Bitcoin (on-chain): `bc1qc75tj6gs06r0hjwy8z6tdkg92tm39wnzwj4lah`
- Silent payment (private on-chain, needs a wallet like Cake or BlueWallet): `sp1qq0s22v57t06499r29yfnwsf408uqzneufpzvy4ennd8dedfwdm08qqes6lwp8uzapmf2x2dhpsfcrhh6j70grs5dfyx7235ae6yl0jr3tcqfym4g`
- Nostr: `npub1mgvlrnf5hm9yf0n5mf9nqmvarhvxkc6remu5ec3vf8r0txqkuk7su0e7q2`

Donations are voluntary gifts and unlock nothing in the game.

In-game donation QR codes use the same addresses — the booth DONATE screen offers zap, on-chain and silent-payment tabs.

## License

MIT. See [LICENSE](./LICENSE).
