# dmarc-reporties Postal Mime fork

This tree is based exactly on Postal Mime 3.0.0, upstream commit
`e7c35dd9fcddaf73a1359256b1e4865e5cd33521`, published with npm integrity
`sha512-Z4a9ar2Bv3YpK3IXag+Yda30k7bMZfpRuUGyqtHnZ2pjHG8Bl62EhZIk4n1dzv00gfzP9g+94e9kd8+XmjVWLA==`.

The local version is `3.0.0-dmarc-reporties.1`. Its only API addition is the
synchronous `allocationGuard` option used to reject MIME part, logical header and
attachment-result cardinality before the corresponding object or retained entry is
allocated. The same guard is propagated through nested `message/rfc822` parsers.

The upstream MIT-0 licence notice is retained in `LICENSE.txt`.
