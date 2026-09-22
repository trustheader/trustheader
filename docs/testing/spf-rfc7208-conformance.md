# SPF RFC 7208 conformance subset

This project analyses published SPF records. It does not evaluate an SMTP
client IP, sender, or HELO identity and does not produce the RFC `pass`,
`fail`, `softfail`, `neutral`, `temperror`, or `permerror` result for a
message. The OpenSPF evaluator suite is therefore split by capability rather
than treated as 197 interchangeable pass/fail fixtures.

The adopted subset lives in
`test/assessment/checks/spf/rfc7208-conformance.test.ts`. It runs 127 named
cases against record retrieval and selection, record grammar, recursive
lookup accounting, void lookup accounting, and the MX/PTR secondary limits.
The remaining 70 cases are recorded below; none is reported as a pass or
silently dropped.

## Source, version, and licence

- Corpus: OpenSPF RFC 7208 test suite, release 2014.04.
- Frozen corpus copy: `ValiMail/coppertone`, commit
  `713abca363810817c7ed8f1459c323034ddc16d2`, file
  `spec/rfc7208-tests.yml`.
- Corpus URL:
  <https://raw.githubusercontent.com/ValiMail/coppertone/713abca363810817c7ed8f1459c323034ddc16d2/spec/rfc7208-tests.yml>
- Corpus SHA-256:
  `21898d81dc69e245a6025978b9d8ed7fff344cd5d2d862281f60c9be7c10bb20`.
- Corpus size and case count: 75,838 bytes and 197 cases across 16 YAML
  documents.
- Licence evidence: the matching upstream suite distribution stores
  `rfc7208-tests.LICENSE` beside `rfc7208-tests.yml` in `sdgathman/pyspf`,
  commit `1042e9e15dd29047dc9b0a1bb77437e2fd81e775`:
  <https://raw.githubusercontent.com/sdgathman/pyspf/1042e9e15dd29047dc9b0a1bb77437e2fd81e775/test/rfc7208-tests.LICENSE>.
- Licence-file SHA-256:
  `5f0966386999bf30ee03e02ee9caab8752ae1aefad317bd6e0646ba636f3e111`.
- SPDX licence: `BSD-3-Clause`.
- Redistribution verdict: permitted, including modified source forms, when
  the copyright notice, three conditions, and disclaimer are retained. The
  complete notice is reproduced below before any adapted corpus content.
- Standard used to classify the cases: RFC 7208 fetched from
  <https://www.rfc-editor.org/rfc/rfc7208.txt>, SHA-256
  `3cca3f2551f50d24a7b6423a7451d285df077863dab4bb261080ee87844f2d5b`.

The full YAML is not vendored. The test is a minimal adaptation that keeps the
published case IDs and the property under test. Addresses were replaced by
RFC 5737 and RFC 3849 documentation addresses; hostnames use reserved
example names.

## Adopted cases

| Published suite section                |   Count | Applicable product contract                                     |
| -------------------------------------- | ------: | --------------------------------------------------------------- |
| Initial processing                     |       6 | SPF and non-SPF TXT character handling                          |
| Record lookup                          |       7 | TXT selection, legacy type 99 evidence, and DNS errors          |
| Selecting records                      |      10 | version selection, split strings, case, duplicates, and absence |
| Record evaluation                      |       6 | whole-record grammar and modifier/mechanism disambiguation      |
| ALL mechanism syntax                   |       5 | `all` grammar and legal ordering                                |
| PTR mechanism syntax                   |       2 | argument and CIDR grammar                                       |
| A mechanism syntax                     |      19 | domain-spec and dual-CIDR grammar                               |
| Include mechanism semantics and syntax |       3 | required domain-spec and forbidden CIDR grammar                 |
| MX mechanism syntax                    |      16 | domain-spec and dual-CIDR grammar                               |
| EXISTS mechanism syntax                |       3 | required domain-spec and forbidden CIDR grammar                 |
| IP4 mechanism syntax                   |       8 | address and CIDR grammar                                        |
| IP6 mechanism syntax                   |       9 | address and CIDR grammar                                        |
| Semantics of exp and other modifiers   |      12 | modifier names, duplicates, and domain-spec grammar             |
| Macro expansion rules                  |      10 | macro grammar only, not runtime expansion                       |
| Processing limits                      |      11 | lookup, void, recursion, MX, PTR, and A accounting              |
| **Total adopted**                      | **127** |                                                                 |

## Resolved disagreements

The first run found eight disagreements representing four production grammar
defects. They are now ordinary conformance assertions:

- A and MX domain-spec parsing accepts visible colon and non-numeric slash
  characters rather than mistaking every slash for CIDR syntax (section 7.1).
- A and MX reject a numeric top label, which lacks the required `ALPHA`
  character (section 7.1).
- An `exp=` domain-spec rejects `%{r}` because `c`, `r`, and `t` are only valid
  while expanding the fetched explanation text (section 7.2).

No suite disagreement is classified as a deliberate product difference.

## Out-of-scope cases

Exactly 70 cases require a full message evaluator or runtime macro expansion.
The product cannot run them without inventing a different feature. They are
counted here by published section and reason.

### Initial processing: 7

These validate sender and HELO identity preparation before `check_host()`:
`toolonglabel`, `longlabel`, `emptylabel`, `helo-not-fqdn`,
`helo-domain-literal`, `nolocalpart`, `domain-literal`.

### Record evaluation: 6

These require mechanism evaluation order or a post-expansion DNS target,
rather than record grammar: `redirect-after-mechanisms1`,
`redirect-after-mechanisms2`, `default-result`,
`invalid-domain-empty-label`, `invalid-domain-long`,
`invalid-domain-long-via-macro`.

### PTR mechanism syntax: 4

These compare the connecting IP with validated PTR names:
`ptr-match-target`, `ptr-match-implicit`, `ptr-nomatch-invalid`,
`ptr-match-ip6`.

### A mechanism syntax: 10

These compare the connecting IP with fetched A or AAAA answers:
`a-multi-ip1`, `a-multi-ip2`, `a-nxdomain`, `a-cidr4-0`,
`a-cidr4-0-ip6`, `a-cidr6-0-ip4`, `a-cidr6-0-ip4mapped`,
`a-cidr6-0-ip6`, `a-ip6-dualstack`, `a-cidr6-0-nxdomain`.

### Include mechanism semantics and syntax: 6

These depend on mapping the nested evaluator result into the parent result:
`include-fail`, `include-softfail`, `include-neutral`, `include-temperror`,
`include-permerror`, `include-none`.

### MX mechanism syntax: 5

These compare the connecting IP with addresses returned for MX targets, or
exercise null/implicit MX evaluator behaviour: `mx-multi-ip1`,
`mx-multi-ip2`, `mx-nxdomain`, `mx-empty`, `mx-implicit`.

### EXISTS mechanism syntax: 4

These turn a runtime A lookup into a message-evaluation result:
`exists-ip4`, `exists-ip6`, `exists-ip6only`, `exists-dnserr`.

### IP4 mechanism syntax: 1

`ip4-mapped-ip6` classifies a live connection address as IPv4 rather than
IPv6.

### Semantics of exp and other modifiers: 12

These evaluate redirect/include results or fetch and render explanation text:
`redirect-none`, `redirect-cancels-exp`, `include-ignores-exp`,
`redirect-cancels-prior-exp`, `dorky-sentinel`, `exp-multiple-txt`,
`exp-no-txt`, `exp-dns-error`, `explanation-syntax-error`, `non-ascii-exp`,
`two-exp-records`, `exp-void`.

### Macro expansion rules: 14

These require concrete sender, HELO, evaluator, timestamp, or connecting-IP
values and assert the expanded result: `trailing-dot-exp`,
`exp-txt-macro-char`, `domain-name-truncation`, `v-macro-ip4`,
`v-macro-ip6`, `p-macro-ip4-novalid`, `p-macro-ip4-valid`,
`p-macro-ip6-novalid`, `p-macro-ip6-valid`, `p-macro-multiple`,
`hello-macro`, `invalid-hello-macro`, `hello-domain-literal`,
`require-valid-helo`.

### Test cases from implementation bugs: 1

`bytes-bug` is a full MX evaluation regression specific to another
implementation, not a record-analysis contract.

Out-of-scope audit: 7 + 6 + 4 + 10 + 6 + 5 + 4 + 1 + 12 + 14 + 1 = 70.
Adopted plus out of scope: 127 + 70 = 197.

## BSD-3-Clause notice for the adapted cases

```text
The RFC 7208 test-suite (rfc7208-tests.yml) is
(C) 2006-2008 Stuart D Gathman <stuart@bmsi.com>
    2007-2008 Julian Mehnle <julian@mehnle.net>
         2014 Scott Kitterman <scott@kitterman.com>
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

1. Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.
3. The names of the authors may not be used to endorse or promote products
   derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE AUTHORS ``AS IS'' AND ANY EXPRESS OR
IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS;
OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF
ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```
