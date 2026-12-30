# Cardano Governance API (CGOV)

A **public good infrastructure** for the Cardano ecosystem, providing open access to on-chain governance data.

## Why CGOV?

Cardano's governance system empowers ADA holders to participate in decision-making through DReps, SPOs, and the Constitutional Committee. However, accessing and understanding this data can be challenging.

**CGOV bridges this gap** by providing:

- Real-time governance proposal tracking
- DRep and SPO voting power information
- Constitutional Committee member status
- Treasury withdrawal and Net Change Limit (NCL) data
- Historical voting records

This API powers governance dashboards and tools, making Cardano's democratic processes more transparent and accessible to everyone.

## Public Good Commitment

This project is built and maintained as a **public good** for the Cardano community:

- Open source under MIT license
- Free to use for any governance-related application
- Community contributions welcome
- No rate limiting for reasonable usage

## API Documentation

- **Swagger UI**: `<BASE_URL>/api-docs`
- **GitHub Pages**: https://nomos-guild.github.io/cgov-api/

## For Developers

### IPFS metadata and uploads

Docker Compose reads `.env` for both the API and cron. Use the gateway origins
from your provider dashboard. Keep credentials out of URLs and Git.

```dotenv
IPFS_PRIMARY_GATEWAY=https://your-gateway.myfilebase.com
FILEBASE_GATEWAY_TOKEN=
IPFS_FALLBACK_GATEWAY=https://your-gateway.mypinata.cloud
PINATA_GATEWAY_KEY=
PINATA_JWT=
```

The gateways must be able to retrieve **other users' public CIDs**. Check
[Filebase access controls](https://filebase.com/docs/ipfs/gateways/access-controls)
if you see `404 CONTENT_NOT_HOSTED`. Protect your bandwidth with a
[Filebase access token](https://filebase.com/access-controls/). The server sends it
as `x-filebase-gateway-token` only to a configured `*.myfilebase.com` gateway.
For [Pinata](https://docs.pinata.cloud/gateways/gateway-access-controls),
create a gateway key for reads. The server sends it in the
`x-pinata-gateway-token` header only to a configured `*.mypinata.cloud` gateway.
`PINATA_JWT` is a separate token for public uploads and pinning at
`POST /data/ipfs/upload`. The response keeps the existing public URL format.

After installing dependencies, check reads from PowerShell without starting
cron or connecting to PostgreSQL. These checks use gateway bandwidth. To test
one gateway in isolation, configure only that gateway.

```powershell
npm.cmd run check:ipfs
npm.cmd run check:ipfs -- vote Qmc7jNMWVpNasZwHuz3coxv1aNnA6YQGzixRX7XqM4yTsJ
```

The first command uses a sample proposal. You can specify `proposal` or `vote`,
a bare CID and an optional 64-character hexadecimal anchor hash. Sync checks
that hash against the original IPFS response bytes when Koios supplies it.
Stored proposal metadata, matching vote rationales and usable Koios JSON
avoid unnecessary downloads. IPFS reads try the primary then the fallback,
with up to `IPFS_MAX_CONCURRENCY=3` concurrent reads per process, a
`IPFS_TIMEOUT_MS=10000` timeout per gateway and a 2 MiB response limit.
Repeated failures back off in memory. Without a gateway, IPFS reads are
skipped. Failed reads preserve saved metadata.

During the normal sync, a conflicting proposal title, description or rationale
can be corrected when the document matches the anchor hash supplied by Koios.
The original JSON is kept so later syncs can check it locally. If saved and
incoming fields disagree and verification fails, sync keeps the saved values.
For votes, inline metadata without a verified hash can populate a new row.
It cannot replace an existing rationale. Sync reuses the existing batch read
for votes needing a download. Invalid vote choices, roles or mismatched proposal
IDs are skipped and the sync reports a partial result so the proposal can retry.
There is no historical scan or separate repair schedule. A closed proposal
or a plausible cached record with no conflicting evidence can remain unchanged.

Before deploying, configure GitHub Actions variables `IPFS_PRIMARY_GATEWAY`
and `IPFS_FALLBACK_GATEWAY` and secrets `FILEBASE_GATEWAY_TOKEN`,
`PINATA_GATEWAY_KEY` and `PINATA_JWT`.
Deployment requires at least one read gateway and the upload JWT. Leave
`MAINNET_BLOCKFROST_API_KEY` in place for the remaining blockchain calls.
No database migration is needed.

### AI assistant connection

Chat and history use `SIDANCLAW_API_URL`, `SIDANCLAW_API_KEY`, and
`SIDANCLAW_ASSISTANT_ID`. These legacy variable names also support Use Brian:
set the URL to `https://api.usebrian.ai` and provide the target agent's ID and
matching API key.

For production, configure the GitHub repository variable `SIDANCLAW_API_URL`
and repository secrets `SIDANCLAW_API_KEY` and `SIDANCLAW_ASSISTANT_ID` before
deploying. The workflow defaults to the legacy URL when the variable is unset.
Keep these values aligned with any direct Cloud Run configuration change so
the next deployment preserves the connection. Chat history belongs to the
upstream agent and API key; changing either does not migrate prior sessions.

## Contributing

We welcome contributions from the Cardano community! Whether it's bug fixes, new features, or documentation improvements.

1. Fork the repository
2. Create a feature branch
3. Submit a pull request

## License

MIT License - Free to use, modify, and distribute.

---

**Built with love for the Cardano community**

![Alt](https://repobeats.axiom.co/api/embed/87617f140cbc231931a3c7413c1c3dc7fdb30198.svg "Repobeats analytics image")
