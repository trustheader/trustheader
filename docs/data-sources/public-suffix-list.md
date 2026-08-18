# Public Suffix List

The legacy DMARC discovery comparison downloads the list only from
`https://publicsuffix.org/list/public_suffix_list.dat`, as its publisher requests. The source list
is licensed under the Mozilla Public License 2.0; its header and upstream URL remain the attribution
and licence authority.

RFC 9989 section 4.10's bounded DNS tree walk is the primary organisational-domain algorithm. This
dataset exists only to compare that result with reports whose `discovery_method` is `psl`. It is
compiled at runtime into the `public-suffix-list/current.v1.bin` object in the shared reference-data
R2 bucket, using the same current/previous promotion helper as the IP-to-ASN index. It is not bundled
with the application.
