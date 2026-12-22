# dmarc-reporties Postal Mime fork

This tree is based exactly on Postal Mime 3.0.0, upstream commit
`e7c35dd9fcddaf73a1359256b1e4865e5cd33521`, published with npm integrity
`sha512-Z4a9ar2Bv3YpK3IXag+Yda30k7bMZfpRuUGyqtHnZ2pjHG8Bl62EhZIk4n1dzv00gfzP9g+94e9kd8+XmjVWLA==`.

The local version is `3.0.0-dmarc-reporties.1`. Its changes over upstream are:

- The synchronous `allocationGuard` option used to reject MIME part, logical header and
  attachment-result cardinality before the corresponding object or retained entry is allocated.
  The same guard is propagated through nested `message/rfc822` parsers.
- `mimeBodyLines`, a further `allocationGuard` dimension, charged before each body line is decoded.
- `byte-collector.js`, used by the pass-through and base64 decoders to copy body bytes into blocks.
  Upstream keeps one array entry or more for each line, so a message of short lines used far more
  memory than its size.
- Preserving an empty `text/plain` node as `email.text = ""` instead of `undefined` when the
  MIME part exists with an empty body (e.g. ARF Part 1).

The upstream MIT-0 licence notice is retained in `LICENSE.txt`.
