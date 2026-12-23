# Design references

> **Archived web designs.** The screens and inline styles below describe the console before Orbit v3.
> Use the current app shell in `src/client/app-shell.jsx` for new web work. The notification
> templates and content references remain available here.

`trustheader/` holds the exported design handoff: the app screens, the notification email templates,
the shared shell specification and the tokens. It is a **specification**, not shippable code — the
artboards are authored in a design-tool component format. Recreate each surface in the React client
using the patterns already there, and treat the inline style values as the spec.
