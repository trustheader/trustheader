# Email security reporting service

This repository is licensed under the GNU Affero General Public License, version 3. The complete
licence text is in [LICENSE](LICENSE).

AGPL-3.0 covers network use as well as redistribution. Someone hosting a modified version for
users must make the complete corresponding source for that running version available to those
users, including the changes and the build configuration needed to reproduce it. The application
has a `/source` notice surface for the operator's source offer; the authenticated application Worker
must wire that route into its request handler before deployment.

Every future bundled dataset needs a licence and redistribution review before it is added. Record
the licence, permitted redistribution terms, attribution requirements, and any self-hoster key
requirement in the task introducing it. This repository currently bundles no third-party dataset.

## Local development

The local harness uses four separate local Worker processes and a shared ignored state directory.
The configurations disable remote bindings and use synthetic D1, R2, KV, and Queue resources:

```sh
node scripts/dev/run-local.mjs
```

The processes listen on these loopback ports:

- app: `8787`
- ingest: `8788`
- processor: `8789`
- public: `8790`

Apply the schema and load representative synthetic rows into the local D1 database with:

```sh
node scripts/dev/seed.mjs
```

With the ingest process running, trigger its local email endpoint using the reserved-domain fixture:

```sh
node scripts/dev/trigger-email.mjs
```

The fixture is at `test/fixtures/dx/email-message.eml`; it contains no real address or personal
data. Pass another local ingest port as the first argument when needed.

The Vite development loop runs the SPA and the app Worker together, with the three other Workers as
auxiliary environments:

```sh
npx vite dev
```

The Vite configuration sets `remoteBindings: false` and persists local state under
`.wrangler/dx-state`. Do not use a remote-development flag for these commands.
