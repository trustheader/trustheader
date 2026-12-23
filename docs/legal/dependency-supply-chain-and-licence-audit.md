---
kind: reference
reader: operator
---

# Dependency, supply-chain and licence audit

Audit date: 2026-08-21
Scope: resolved package-lock.json tree, installed package metadata where available, tracked reference-data manifest, and the four deployed Worker configurations. This report deliberately omits deployment identifiers, domain names, email addresses, credential values, source IPs, account/tenant identifiers, and private corpus values.

## Executive verdict

**Redistribution verdict: conditionally compatible with AGPL-3.0.** The 203 resolved npm package entries have a known licence, and none is identified as incompatible with distribution alongside an AGPL-3.0 application. The tree includes weak-copyleft licences (MPL-2.0 and LGPL-3.0-or-later), whose notice/source obligations must be retained when the corresponding material is redistributed or modified; they are not a licence conflict on the evidence available. Font assets are OFL-1.1 and require their licence and reserved-font-name conditions to be preserved. No proprietary, non-commercial, source-available-only, or unknown package licence is present.

This is a dependency and dataset audit, not legal advice. A release must preserve the relevant package notices and copyleft-source obligations in its distributed source/binary artefacts.

| Licence expression | Resolved entries |
|---|---:|
| 0BSD | 3 |
| Apache-2.0 | 36 |
| BSD-3-Clause | 2 |
| CC0-1.0 | 1 |
| ISC | 5 |
| LGPL-3.0-or-later | 10 |
| MIT | 118 |
| MIT OR Apache-2.0 | 13 |
| MIT-0 | 1 |
| MPL-2.0 | 12 |
| OFL-1.1 | 2 |

Resolved scope counts: **203 total**; **11 production-direct**; **12 build-direct**; **180 transitive**. The lockfile retains optional binaries for multiple operating systems. Where that optional package was not installed on this host, its licence is taken from an installed same-release platform sibling from the same package family; these rows are marked accordingly. This closes the local-manifest metadata gap without claiming the uninstalled binary was executed.

## Dependency inventory

Every node_modules package entry in the npm v3 lockfile is listed below at its exact resolved version. “Build direct” is a root development dependency; “production direct” is a root runtime dependency. A build-time dependency is not automatically part of a deployed Worker bundle, but compromise before/during build can alter generated deployment artefacts and is therefore in scope.

| Package | Resolved version | Licence | Scope | Licence evidence |
|---|---|---|---|---|
| @biomejs/biome | 2.5.9 | MIT OR Apache-2.0 | build direct | installed package manifest |
| @biomejs/cli-darwin-arm64 | 2.5.9 | MIT OR Apache-2.0 | transitive | installed package manifest |
| @biomejs/cli-darwin-x64 | 2.5.9 | MIT OR Apache-2.0 | transitive | same-release installed platform sibling |
| @biomejs/cli-linux-arm64 | 2.5.9 | MIT OR Apache-2.0 | transitive | same-release installed platform sibling |
| @biomejs/cli-linux-arm64-musl | 2.5.9 | MIT OR Apache-2.0 | transitive | same-release installed platform sibling |
| @biomejs/cli-linux-x64 | 2.5.9 | MIT OR Apache-2.0 | transitive | same-release installed platform sibling |
| @biomejs/cli-linux-x64-musl | 2.5.9 | MIT OR Apache-2.0 | transitive | same-release installed platform sibling |
| @biomejs/cli-win32-arm64 | 2.5.9 | MIT OR Apache-2.0 | transitive | same-release installed platform sibling |
| @biomejs/cli-win32-x64 | 2.5.9 | MIT OR Apache-2.0 | transitive | same-release installed platform sibling |
| @cloudflare/kv-asset-handler | 0.5.0 | MIT OR Apache-2.0 | transitive | installed package manifest |
| @cloudflare/unenv-preset | 2.16.1 | MIT OR Apache-2.0 | transitive | installed package manifest |
| @cloudflare/vite-plugin | 1.52.1 | MIT | build direct | installed package manifest |
| @cloudflare/vitest-pool-workers | 0.22.0 | MIT | build direct | installed package manifest |
| @cloudflare/vitest-pool-workers/node_modules/@cloudflare/workerd-darwin-64 | 1.20260815.1 | Apache-2.0 | transitive | same-release installed platform sibling |
| @cloudflare/vitest-pool-workers/node_modules/@cloudflare/workerd-darwin-arm64 | 1.20260815.1 | Apache-2.0 | transitive | installed package manifest |
| @cloudflare/vitest-pool-workers/node_modules/@cloudflare/workerd-linux-64 | 1.20260815.1 | Apache-2.0 | transitive | same-release installed platform sibling |
| @cloudflare/vitest-pool-workers/node_modules/@cloudflare/workerd-linux-arm64 | 1.20260815.1 | Apache-2.0 | transitive | same-release installed platform sibling |
| @cloudflare/vitest-pool-workers/node_modules/@cloudflare/workerd-windows-64 | 1.20260815.1 | Apache-2.0 | transitive | same-release installed platform sibling |
| @cloudflare/vitest-pool-workers/node_modules/miniflare | 5.20260815.0-alpha | MIT | transitive | installed package manifest |
| @cloudflare/vitest-pool-workers/node_modules/workerd | 1.20260815.1 | Apache-2.0 | transitive | installed package manifest |
| @cloudflare/vitest-pool-workers/node_modules/wrangler | 4.124.0 | MIT OR Apache-2.0 | transitive | installed package manifest |
| @cloudflare/workerd-darwin-64 | 1.20260811.1 | Apache-2.0 | transitive | same-release installed platform sibling |
| @cloudflare/workerd-darwin-arm64 | 1.20260811.1 | Apache-2.0 | transitive | installed package manifest |
| @cloudflare/workerd-linux-64 | 1.20260811.1 | Apache-2.0 | transitive | same-release installed platform sibling |
| @cloudflare/workerd-linux-arm64 | 1.20260811.1 | Apache-2.0 | transitive | same-release installed platform sibling |
| @cloudflare/workerd-windows-64 | 1.20260811.1 | Apache-2.0 | transitive | same-release installed platform sibling |
| @cspotcode/source-map-support | 0.8.1 | MIT | transitive | installed package manifest |
| @emnapi/runtime | 1.11.3 | MIT | transitive | same-release installed platform sibling |
| @esbuild/aix-ppc64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/android-arm | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/android-arm64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/android-x64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/darwin-arm64 | 0.28.1 | MIT | transitive | installed package manifest |
| @esbuild/darwin-x64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/freebsd-arm64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/freebsd-x64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-arm | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-arm64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-ia32 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-loong64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-mips64el | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-ppc64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-riscv64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-s390x | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/linux-x64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/netbsd-arm64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/netbsd-x64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/openbsd-arm64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/openbsd-x64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/openharmony-arm64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/sunos-x64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/win32-arm64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/win32-ia32 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @esbuild/win32-x64 | 0.28.1 | MIT | transitive | same-release installed platform sibling |
| @fontsource-variable/geist | 5.3.0 | OFL-1.1 | production direct | installed package manifest |
| @fontsource-variable/jetbrains-mono | 5.3.0 | OFL-1.1 | production direct | installed package manifest |
| @img/colour | 1.1.0 | MIT | transitive | installed package manifest |
| @img/sharp-darwin-arm64 | 0.35.2 | Apache-2.0 | transitive | installed package manifest |
| @img/sharp-darwin-x64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-freebsd-wasm32 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-libvips-darwin-arm64 | 1.3.1 | LGPL-3.0-or-later | transitive | installed package manifest |
| @img/sharp-libvips-darwin-x64 | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-libvips-linux-arm | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-libvips-linux-arm64 | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-libvips-linux-ppc64 | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-libvips-linux-riscv64 | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-libvips-linux-s390x | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-libvips-linux-x64 | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-libvips-linuxmusl-arm64 | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-libvips-linuxmusl-x64 | 1.3.1 | LGPL-3.0-or-later | transitive | same-release installed platform sibling |
| @img/sharp-linux-arm | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-linux-arm64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-linux-ppc64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-linux-riscv64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-linux-s390x | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-linux-x64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-linuxmusl-arm64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-linuxmusl-x64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-wasm32 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-webcontainers-wasm32 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-win32-arm64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-win32-ia32 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @img/sharp-win32-x64 | 0.35.2 | Apache-2.0 | transitive | same-release installed platform sibling |
| @jridgewell/resolve-uri | 3.1.2 | MIT | transitive | installed package manifest |
| @jridgewell/sourcemap-codec | 1.5.5 | MIT | transitive | installed package manifest |
| @jridgewell/trace-mapping | 0.3.9 | MIT | transitive | installed package manifest |
| @oxc-project/types | 0.144.0 | MIT | transitive | installed package manifest |
| @playwright/test | 1.62.1 | Apache-2.0 | build direct | installed package manifest |
| @poppinss/colors | 4.1.6 | MIT | transitive | installed package manifest |
| @poppinss/dumper | 0.6.5 | MIT | transitive | installed package manifest |
| @poppinss/exception | 1.2.3 | MIT | transitive | installed package manifest |
| @rolldown/binding-android-arm64 | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-darwin-arm64 | 1.2.4 | MIT | transitive | installed package manifest |
| @rolldown/binding-darwin-x64 | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-freebsd-x64 | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-linux-arm-gnueabihf | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-linux-arm64-gnu | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-linux-arm64-musl | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-linux-ppc64-gnu | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-linux-s390x-gnu | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-linux-x64-gnu | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-linux-x64-musl | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-openharmony-arm64 | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-win32-arm64-msvc | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/binding-win32-x64-msvc | 1.2.4 | MIT | transitive | same-release installed platform sibling |
| @rolldown/pluginutils | 1.0.1 | MIT | transitive | installed package manifest |
| @sindresorhus/is | 7.2.0 | MIT | transitive | installed package manifest |
| @speed-highlight/core | 1.2.24 | CC0-1.0 | transitive | installed package manifest |
| @standard-schema/spec | 1.1.0 | MIT | transitive | installed package manifest |
| @types/chai | 5.2.3 | MIT | transitive | installed package manifest |
| @types/deep-eql | 4.0.2 | MIT | transitive | installed package manifest |
| @types/estree | 1.0.9 | MIT | transitive | installed package manifest |
| @types/node | 26.2.0 | MIT | build direct | installed package manifest |
| @types/react | 19.2.18 | MIT | build direct | installed package manifest |
| @types/react-dom | 19.2.4 | MIT | build direct | installed package manifest |
| @vitejs/plugin-react | 6.0.5 | MIT | build direct | installed package manifest |
| @vitest/expect | 4.1.10 | MIT | transitive | installed package manifest |
| @vitest/mocker | 4.1.10 | MIT | transitive | installed package manifest |
| @vitest/pretty-format | 4.1.10 | MIT | transitive | installed package manifest |
| @vitest/runner | 4.1.10 | MIT | transitive | installed package manifest |
| @vitest/snapshot | 4.1.10 | MIT | transitive | installed package manifest |
| @vitest/spy | 4.1.10 | MIT | transitive | installed package manifest |
| @vitest/utils | 4.1.10 | MIT | transitive | installed package manifest |
| assertion-error | 2.0.1 | MIT | transitive | installed package manifest |
| blake3-wasm | 2.1.5 | MIT | transitive | installed package manifest |
| chai | 6.2.2 | MIT | transitive | installed package manifest |
| cjs-module-lexer | 1.2.3 | MIT | transitive | installed package manifest |
| convert-source-map | 2.0.0 | MIT | transitive | installed package manifest |
| cookie | 1.1.1 | MIT | transitive | installed package manifest |
| csstype | 3.2.3 | MIT | transitive | installed package manifest |
| detect-libc | 2.1.2 | Apache-2.0 | transitive | installed package manifest |
| echarts | 6.1.0 | Apache-2.0 | production direct | installed package manifest |
| echarts/node_modules/tslib | 2.3.0 | 0BSD | transitive | installed package manifest |
| error-stack-parser-es | 1.0.5 | MIT | transitive | installed package manifest |
| es-module-lexer | 2.3.2 | MIT | transitive | installed package manifest |
| esbuild | 0.28.1 | MIT | transitive | installed package manifest |
| estree-walker | 3.0.3 | MIT | transitive | installed package manifest |
| expect-type | 1.4.0 | Apache-2.0 | transitive | installed package manifest |
| fdir | 6.5.0 | MIT | transitive | installed package manifest |
| fflate | 0.8.3 | MIT | production direct | installed package manifest |
| fsevents | 2.3.3 | MIT | transitive | installed package manifest |
| jose | 6.2.9 | MIT | production direct | installed package manifest |
| kleur | 4.1.5 | MIT | transitive | installed package manifest |
| lightningcss | 1.33.0 | MPL-2.0 | transitive | installed package manifest |
| lightningcss-android-arm64 | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-darwin-arm64 | 1.33.0 | MPL-2.0 | transitive | installed package manifest |
| lightningcss-darwin-x64 | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-freebsd-x64 | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-linux-arm-gnueabihf | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-linux-arm64-gnu | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-linux-arm64-musl | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-linux-x64-gnu | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-linux-x64-musl | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-win32-arm64-msvc | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lightningcss-win32-x64-msvc | 1.33.0 | MPL-2.0 | transitive | same-release installed platform sibling |
| lucide-react | 1.33.0 | ISC | production direct | installed package manifest |
| magic-string | 0.30.21 | MIT | transitive | installed package manifest |
| miniflare | 5.20260811.1-alpha | MIT | transitive | installed package manifest |
| nanoid | 3.3.18 | MIT | transitive | installed package manifest |
| obug | 2.1.4 | MIT | transitive | installed package manifest |
| path-to-regexp | 6.3.0 | MIT | transitive | installed package manifest |
| pathe | 2.0.3 | MIT | transitive | installed package manifest |
| picocolors | 1.1.1 | ISC | transitive | installed package manifest |
| picomatch | 4.0.5 | MIT | transitive | installed package manifest |
| playwright | 1.62.1 | Apache-2.0 | transitive | installed package manifest |
| playwright-core | 1.62.1 | Apache-2.0 | transitive | installed package manifest |
| playwright/node_modules/fsevents | 2.3.2 | MIT | transitive | installed package manifest |
| postal-mime | 3.0.0 | MIT-0 | production direct | installed package manifest |
| postcss | 8.5.26 | MIT | transitive | installed package manifest |
| react | 19.2.8 | MIT | production direct | installed package manifest |
| react-dom | 19.2.8 | MIT | production direct | installed package manifest |
| rolldown | 1.2.4 | MIT | transitive | installed package manifest |
| saxes | 6.0.0 | ISC | production direct | installed package manifest |
| scheduler | 0.27.0 | MIT | transitive | installed package manifest |
| semver | 7.8.5 | ISC | transitive | installed package manifest |
| sharp | 0.35.2 | Apache-2.0 | transitive | installed package manifest |
| siginfo | 2.0.0 | ISC | transitive | installed package manifest |
| source-map-js | 1.2.1 | BSD-3-Clause | transitive | installed package manifest |
| stackback | 0.0.2 | MIT | transitive | installed package manifest |
| std-env | 4.2.0 | MIT | transitive | installed package manifest |
| supports-color | 10.2.2 | MIT | transitive | installed package manifest |
| tinybench | 2.9.0 | MIT | transitive | installed package manifest |
| tinyexec | 1.3.0 | MIT | transitive | installed package manifest |
| tinyglobby | 0.2.17 | MIT | transitive | installed package manifest |
| tinyrainbow | 3.1.1 | MIT | transitive | installed package manifest |
| tslib | 2.8.1 | 0BSD | transitive | same-release installed platform sibling |
| typescript | 6.0.3 | Apache-2.0 | build direct | installed package manifest |
| ulid | 3.0.2 | MIT | production direct | installed package manifest |
| undici | 7.29.0 | MIT | transitive | installed package manifest |
| undici-types | 8.3.0 | MIT | transitive | installed package manifest |
| unenv | 2.0.0-rc.24 | MIT | transitive | installed package manifest |
| vite | 8.2.1 | MIT | build direct | installed package manifest |
| vitest | 4.1.10 | MIT | build direct | installed package manifest |
| why-is-node-running | 2.3.0 | MIT | transitive | installed package manifest |
| workerd | 1.20260811.1 | Apache-2.0 | transitive | installed package manifest |
| wrangler | 4.123.0 | MIT OR Apache-2.0 | build direct | installed package manifest |
| ws | 8.21.0 | MIT | transitive | installed package manifest |
| xmlchars | 2.2.0 | MIT | transitive | installed package manifest |
| youch | 4.1.0-beta.10 | MIT | transitive | installed package manifest |
| youch-core | 0.3.3 | MIT | transitive | installed package manifest |
| zod | 4.4.3 | MIT | transitive | installed package manifest |
| zrender | 6.1.0 | BSD-3-Clause | transitive | installed package manifest |
| zrender/node_modules/tslib | 2.3.0 | 0BSD | transitive | installed package manifest |

## Dataset and factual-data inventory

| Material | Local consumer / packaging | Acquisition | Licence | Redistribution verdict |
|---|---|---|---|---|
| IP-to-ASN combined feed | Processor transforms it into a versioned REFERENCE_DATA object; not bundled in repository or Worker | Fetch at runtime | PDDL-1.0 / public domain | **Permitted.** Credit retained in data-source documentation. |
| Public Suffix List | Processor transforms it into a versioned REFERENCE_DATA object; derived payload embeds source and MPL-2.0; not bundled | Fetch at runtime | MPL-2.0 | **Permitted subject to MPL-2.0 obligations.** Preserve source/licence metadata and make any modification-covered source available. |
| DKIM selector catalogue | Project-authored JSON bundled with source | Maintained factual catalogue with cited public sources | AGPL-3.0-only | **Permitted.** It is project material; retain source URLs and do not add facts copied from private/customer data or sources with unknown terms. |
| Sending-platform seeds | Project-authored source data, bundled | Maintained factual seeds; DNS re-verifies SPF on refresh | AGPL-3.0-only | **Permitted.** |
| BIMI mailbox-provider support facts | Project-authored source summary, bundled | Maintained factual summary | AGPL-3.0-only | **Permitted.** |
| Bulk-sender mandate facts | Project-authored source summary, bundled | Maintained factual summary | AGPL-3.0-only | **Permitted.** |
| STARTTLS validation-result registry facts | Represented in parser source | Public registry facts | CC0-1.0 | **Permitted.** Attribution is not required; provenance is retained. |
| Team Cymru IP-to-ASN service/data | No current consumer; removed | Not acquired | No established downstream-redistribution licence | **Not approved.** Do not restore without written/documented permission covering the use and downstream redistribution. |
| Geolocation dataset | No current consumer | Not acquired | N/A | **Not shipped.** If introduced, only a source with an AGPL-compatible redistribution grant may be used; previous feasibility findings identify several excluded proprietary/restricted sources. |

The tracked test fixtures are test data, not shipped application/reference datasets; real operator inbox material is gitignored and was not read or used in this audit.

## Current vulnerability inventory

Command run against the resolved npm tree on 2026-08-21:

npm audit --json

Result: **0 advisories** (0 critical, 0 high, 0 moderate, 0 low). Therefore there are no individual package advisories to rate for deployed-Worker reachability at this audit point. This result covers advisories known to npm for the lockfile tree; it does not establish absence of unpublished vulnerabilities, Cloudflare runtime defects, or CVEs outside npm’s advisory feed.

For future advisories, rate reachability by the Worker bundle that imports the vulnerable code, then by the binding map below—not merely by upstream CVSS/severity. A production runtime dependency can execute only with the capabilities bound to its deployed Worker; a build-only compromise can affect artefacts for any Worker produced by that build.

## Compromised-dependency blast-radius map

The map is from the current Worker configuration and frozen Worker boundaries. It lists capabilities available to compromised code in that Worker, not a claim that every currently bundled dependency is imported by every Worker.

| Worker | Reachable trigger | Bound capabilities a compromised runtime dependency could use | Explicitly absent from this Worker’s configured binding set |
|---|---|---|---|
| ingest | Inbound email handler; no HTTP route | Read/write raw archive (ARCHIVE); send queue pointers (INGEST_QUEUE); read configured forward-recipient secret when the configured forward disposition executes; access telemetry subject-key secret binding. It also receives hostile message bytes and envelope metadata. | D1, KV, reference-data R2, Analytics Engine, Durable Object, outbound email binding, report-auth DNS credentials, webhook-signing secret, public HTTP rate limiter. |
| processor | Queue consumer and scheduled trigger; no public HTTP route | Read/write D1 (DB); read/write raw archive and reference-data R2 (ARCHIVE, REFERENCE_DATA); consume/send the ingest and dead-letter queues; use KV (CACHE), Analytics Engine (ANALYTICS), tenant Durable Object, and scoped outbound email (EMAIL); access telemetry subject-key and webhook-signing secret bindings. | Dashboard auth secrets, report-auth DNS token/zone credentials, app/public HTTP rate limiters. |
| app | Authenticated HTTP Worker | Read/write D1, raw archive and reference-data R2; send ingest queue pointers; call tenant Durable Object; use Analytics Engine, KV, scoped outbound email, and app rate limiter. It can read Access configuration secrets, report-auth DNS token/zone credentials, webhook-signing secret, and telemetry subject-key secret. | Queue consumption, dead-letter queue binding, public TLS-report rate limiter. |
| public | Anonymous policy endpoints and TLS-report POST | Read/write D1 and raw archive; send ingest queue pointers; invoke public rate limiter. Its anonymous ingress makes input-triggered execution externally reachable. | Secrets-store bindings, KV, reference-data R2, Analytics Engine, Durable Object, outbound email, queue consumption, and dashboard/auth/report-auth credentials. |

A compromised package can make arbitrary use of available Worker APIs, including reading sensitive records from a readable store or writing/destructively altering data in a writable store. The public Worker has the narrowest configured capability set but the broadest untrusted reachability; the app Worker has the broadest credential reach and must remain authenticated in code; processor has the broadest data-plane reach; ingest is intentionally limited to archive-and-queue work.

## Findings and release gates

1. **No current npm vulnerability finding.** Re-run npm audit --json against the exact release lockfile immediately before public release and attach its dated result to the release evidence.
2. **No incompatible or unknown resolved npm licence found.** Preserve notices for MIT/Apache/BSD/ISC/0BSD/MIT-0/OFL and satisfy MPL/LGPL conditions when distributing their material. Do not silently remove the licence-evidence column when regenerating this audit.
3. **Dataset posture is compliant only while acquisition stays as recorded.** The two external datasets are runtime-fetched into reference-data storage, not repository/Worker-bundled. Replacing either source, bundling a snapshot, or adding geolocation requires a new licence review before merge.
4. **Credential and data blast radius remains materially uneven.** A malicious app-bundle dependency can access report-auth DNS credentials; processor can mutate the largest set of data-plane stores. This is architectural evidence for dependency pinning, release-time audit, and keeping Worker entrypoints/capabilities separate.

## Reproduction and maintenance

Inventory method: enumerate every package-lock.json packages entry below node_modules; use its exact version; read installed package.json licence metadata; for uninstalled optional platform variants, use the declared licence of a same-release installed sibling in the same package family. Dataset method: inspect docs/data-sources/README.md, its linked source notes, and code consumers. Binding method: inspect the four environment blocks in wrangler.jsonc against the Worker-boundary contract.

Regenerate/review this artefact whenever package.json, package-lock.json, a reference-data source/format, or a Worker binding changes. A package with genuinely missing licence metadata, a new non-permissive licence, a non-redistributable dataset, or a newly reachable advisory is a release blocker until separately resolved.
