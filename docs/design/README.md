# Design references

> **Archived web designs.** The screens and inline styles below describe the console before Orbit v3.
> Use the current app shell in `src/client/app-shell.jsx` for new web work. The notification
> templates and content references remain available here.

`trustheader/` holds the exported design handoff: the app screens, the notification email templates,
the shared shell specification and the tokens. It is a **specification**, not shippable code — the
artboards are authored in a design-tool component format. Recreate each surface in the React client
using the patterns already there, and treat the inline style values as the spec.

## Re-landing an updated export

The design tool's canvas is the source, and this directory is a copy of an export from it. **Two
things must be redone every time a new bundle lands**, because neither survives a re-export:

- **Sample data reintroduces a real monitored domain.** The canvas holds it, so each export brings it
  back. Replace it with `example.com` before committing. This repository is bound for public release
  and the rule against real monitored domains in `docs/` applies here like anywhere else.
  Fixing it in the canvas is the only permanent fix; until then, sweep after every export.
- **Mailbox providers named as observed sending sources stay.** Naming a third party to attribute
  observed mail is data, not comparison, and a source table that anonymises its senders cannot tell
  an operator which platform sends their mail. Do not sanitise those.

`biome.json` excludes this directory (`!!docs/design/trustheader` under `files.includes`). That is
deliberate: reformatting an export would make every future bundle produce a spurious diff against
a file nobody here authored.
