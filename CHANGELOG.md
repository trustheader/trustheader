# Changelog

## [1.3.3](https://github.com/trustheader/trustheader/compare/v1.3.2...v1.3.3) (2027-01-02)


### Miscellaneous

* add LOOP.md with guarded-paths list ([#432](https://github.com/trustheader/trustheader/issues/432)) ([bf05a6d](https://github.com/trustheader/trustheader/commit/bf05a6df90ea3298b7928ce88cd2b1b109c9df37))
* **ci:** retire the trigger-docs-sync workflow ([#457](https://github.com/trustheader/trustheader/issues/457)) ([a693f8d](https://github.com/trustheader/trustheader/commit/a693f8de5cd2aa72cc80744650c16ec1cd19cb0c))
* **deps:** update dependency jose to v6.3.2 ([#460](https://github.com/trustheader/trustheader/issues/460)) ([be23d2c](https://github.com/trustheader/trustheader/commit/be23d2cc9544905b8aefeadf8ac75ce6d8f6f2d3))
* **deps:** update dependency minimatch to v11.0.33 ([#448](https://github.com/trustheader/trustheader/issues/448)) ([176026c](https://github.com/trustheader/trustheader/commit/176026c1abf74dcc0fd83a745c3bb69c8294bd52))
* **deps:** update dependency rknightion/.github to v1.71.0 ([#427](https://github.com/trustheader/trustheader/issues/427)) ([1dd0cf9](https://github.com/trustheader/trustheader/commit/1dd0cf9c7916b4bd144a22a9ba9fec656c6b77e2))
* **deps:** update dependency rknightion/.github to v1.72.0 ([#431](https://github.com/trustheader/trustheader/issues/431)) ([686d79d](https://github.com/trustheader/trustheader/commit/686d79d437445d3b55c9320cb550c10e1a55d237))
* **deps:** update dependency rknightion/.github to v1.72.1 ([#450](https://github.com/trustheader/trustheader/issues/450)) ([a0cc1d5](https://github.com/trustheader/trustheader/commit/a0cc1d566a7bb7b25c3f18ca26b6674d3b2d1f00))
* **deps:** update dependency rknightion/.github to v1.72.2 ([#459](https://github.com/trustheader/trustheader/issues/459)) ([1dc9274](https://github.com/trustheader/trustheader/commit/1dc9274fd7e34f2a14c04ee989a60b3c222693ad))
* **deps:** update dependency workerd to v1.20261229.1 ([#405](https://github.com/trustheader/trustheader/issues/405)) ([dadab72](https://github.com/trustheader/trustheader/commit/dadab720322e5d9d39cec55969c44b3060a6914c))
* **vended:** sync from rknightion/.github main ([#455](https://github.com/trustheader/trustheader/issues/455)) ([a058c34](https://github.com/trustheader/trustheader/commit/a058c34a463c7dfc930fcf283ecc423e4c65d6ba))
* **vended:** sync from rknightion/.github main ([#456](https://github.com/trustheader/trustheader/issues/456)) ([ea5d20e](https://github.com/trustheader/trustheader/commit/ea5d20e5985eb8610899509971f6c0580e3b8195))

## [1.3.2](https://github.com/trustheader/trustheader/compare/v1.3.1...v1.3.2) (2026-12-30)


### Miscellaneous

* **deps:** update dependency rknightion/.github to v1.70.2 ([#425](https://github.com/trustheader/trustheader/issues/425)) ([35a34f1](https://github.com/trustheader/trustheader/commit/35a34f1036bf95081dac7e51f7893a095c5ed38e))

## [1.3.1](https://github.com/trustheader/trustheader/compare/v1.3.0...v1.3.1) (2026-12-30)


### Bug Fixes

* align policy discovery and reporting record selection ([#420](https://github.com/trustheader/trustheader/issues/420)) ([db19ece](https://github.com/trustheader/trustheader/commit/db19ece079ac80023412662cc9ee8b15fcaf10f8))
* distinguish platform guidance from verified DNS instructions ([#418](https://github.com/trustheader/trustheader/issues/418)) ([c93eb39](https://github.com/trustheader/trustheader/commit/c93eb39caf70e3c8ce280b4123247c87b0337be5))
* link form feedback and account for programmatic report routes ([#424](https://github.com/trustheader/trustheader/issues/424)) ([e56fdde](https://github.com/trustheader/trustheader/commit/e56fddea139524fe2b16e2fb92f54baa3dc0a86e))
* read IMAP replies on demand during delivery ([#419](https://github.com/trustheader/trustheader/issues/419)) ([2e1f48a](https://github.com/trustheader/trustheader/commit/2e1f48a2f434a72cbb1e7ba17ad7b4043ad872a4))
* retire singleton writes and exclude unknown alignment from failure rates ([#423](https://github.com/trustheader/trustheader/issues/423)) ([3d83061](https://github.com/trustheader/trustheader/commit/3d83061b2185fcfaba9db22fab7c84a5808ebfa6))


### Refactoring

* retire unused cleanup and reporting paths and ingest wrappers ([#421](https://github.com/trustheader/trustheader/issues/421)) ([0b8f22e](https://github.com/trustheader/trustheader/commit/0b8f22ea9ca8c5d2f2adba83e77c7ba2f0024d21))


### Documentation

* refresh documentation for changes since 0e8740d739a7 ([#422](https://github.com/trustheader/trustheader/issues/422)) ([270dad2](https://github.com/trustheader/trustheader/commit/270dad290336ac5bca6578108a6eb21b38fb6bf5))
* refresh documentation for changes since 3a8c080ea8a0 ([#406](https://github.com/trustheader/trustheader/issues/406)) ([0e8740d](https://github.com/trustheader/trustheader/commit/0e8740d739a7c8913732107b0fba902f804857a5))


### Miscellaneous

* **deps:** update dependency rknightion/.github to v1.70.1 ([#408](https://github.com/trustheader/trustheader/issues/408)) ([d80099f](https://github.com/trustheader/trustheader/commit/d80099fa22d0f5b60ba90ab6aeda64fb00190263))

## [1.3.0](https://github.com/trustheader/trustheader/compare/v1.2.5...v1.3.0) (2026-12-29)


### Features

* display the observed DMARC policy in the domain list ([#390](https://github.com/trustheader/trustheader/issues/390)) ([800db72](https://github.com/trustheader/trustheader/commit/800db72242aadd446a6201ee3887335083ecc627))
* edit cooldown and suppression windows on existing alerts ([#372](https://github.com/trustheader/trustheader/issues/372)) ([9b4b6de](https://github.com/trustheader/trustheader/commit/9b4b6deac540b33c96f9a9b97a34718c92c1c6b4))
* extend sender attribution and show recorded verification dates ([#377](https://github.com/trustheader/trustheader/issues/377)) ([bfb48ec](https://github.com/trustheader/trustheader/commit/bfb48ecd2b8b292afd1ce99a7e9abb5adb2678a0))
* let domain operators manage monitored DKIM selectors ([#380](https://github.com/trustheader/trustheader/issues/380)) ([f1e50c2](https://github.com/trustheader/trustheader/commit/f1e50c2adb05b88e3a5c8ea866f60fb5764e4cd0))
* link console setup and diagnostics to the operator guides ([#391](https://github.com/trustheader/trustheader/issues/391)) ([a310c75](https://github.com/trustheader/trustheader/commit/a310c75246f631548d834c8274b52ef245be5e91))
* manage the email delivery channel for scheduled exports ([#371](https://github.com/trustheader/trustheader/issues/371)) ([120e2d3](https://github.com/trustheader/trustheader/commit/120e2d3e933c52605d913702e43a9552b5ec7b9a))
* show earlier DNS changes from stored snapshots ([#382](https://github.com/trustheader/trustheader/issues/382)) ([abc58ef](https://github.com/trustheader/trustheader/commit/abc58ef3bfec2148e5d0b225498f6de1b420480d))


### Bug Fixes

* align generic OIDC browser origin requirements ([#394](https://github.com/trustheader/trustheader/issues/394)) ([7b24300](https://github.com/trustheader/trustheader/commit/7b24300261078434345d13f9481da4e9f8f3d1b1))
* announce console updates and keep errors available for retry ([#366](https://github.com/trustheader/trustheader/issues/366)) ([cc10c5b](https://github.com/trustheader/trustheader/commit/cc10c5b86a7a4a678732026b96ba7579b12073cc))
* associate console form errors and help with their controls ([#374](https://github.com/trustheader/trustheader/issues/374)) ([b187ca7](https://github.com/trustheader/trustheader/commit/b187ca785e83129e504ff293b53638daeafe737a))
* **deps:** update dependency @m7kni/ui to v3.2.4 ([#379](https://github.com/trustheader/trustheader/issues/379)) ([3579893](https://github.com/trustheader/trustheader/commit/3579893737d94910520092ce23cd992cbf60ebfa))
* distinguish unchecked DNS lookups from observed removals ([#402](https://github.com/trustheader/trustheader/issues/402)) ([fe95430](https://github.com/trustheader/trustheader/commit/fe954301a0a8df94c80e8ef2d858ba3091c01986))
* enforce per-command resource budgets in the mail reader ([#392](https://github.com/trustheader/trustheader/issues/392)) ([43bafb2](https://github.com/trustheader/trustheader/commit/43bafb2e9c6e7cb55b5259b76f2890c5c40a1ec4))
* let operators edit receiving routes during inbound setup ([#367](https://github.com/trustheader/trustheader/issues/367)) ([4e91dc0](https://github.com/trustheader/trustheader/commit/4e91dc05c5410340dfef0f9685f2aab4bed302c0))
* link added domains to setup and prefill discovered subdomains ([#384](https://github.com/trustheader/trustheader/issues/384)) ([a0359a3](https://github.com/trustheader/trustheader/commit/a0359a3e6b1d8e1f8e9ed55efbcf75c963256b28))
* log checkpointed IMAP rejections and drain full batches promptly ([#375](https://github.com/trustheader/trustheader/issues/375)) ([d56fada](https://github.com/trustheader/trustheader/commit/d56fadac13544d950b8ecc35b839bed4adbeb46b))
* read inbound quality details and totals together ([#404](https://github.com/trustheader/trustheader/issues/404)) ([89d98c6](https://github.com/trustheader/trustheader/commit/89d98c6038ab52529a3ac2d3696e520ae5a87f6a))
* report incomplete incident windows without an unreachable cursor ([#399](https://github.com/trustheader/trustheader/issues/399)) ([b0e378d](https://github.com/trustheader/trustheader/commit/b0e378ddd9a7d60c352fbaf8d5dbf2ac82254624))
* require one valid DMARC policy before confirming publication ([#363](https://github.com/trustheader/trustheader/issues/363)) ([59d3aac](https://github.com/trustheader/trustheader/commit/59d3aac95f2e6bf77731ad181a657f5b47b19850))
* share outbound address validation across mail monitoring ([#383](https://github.com/trustheader/trustheader/issues/383)) ([bc72ebf](https://github.com/trustheader/trustheader/commit/bc72ebf23f66a0c63472dc326a8f3e6cff3bf0df))
* show partial inbound quality when channel details are capped ([#397](https://github.com/trustheader/trustheader/issues/397)) ([5062dc6](https://github.com/trustheader/trustheader/commit/5062dc60004b7522d7778e567cc3ec673477b266))
* tell operators when the incident queue omits older entries ([#381](https://github.com/trustheader/trustheader/issues/381)) ([914108f](https://github.com/trustheader/trustheader/commit/914108f888a7c2a70a34932eaaaaa631e5431e70))
* use one SVG policy for hosted BIMI upload and assessment ([#369](https://github.com/trustheader/trustheader/issues/369)) ([e6374f6](https://github.com/trustheader/trustheader/commit/e6374f6c47a13305ec973792b71ac228f86fddbf))


### Performance

* load report charts only when the alignment tab opens ([#385](https://github.com/trustheader/trustheader/issues/385)) ([14015a4](https://github.com/trustheader/trustheader/commit/14015a46ce17849b02bd894e3c0fa907eeacfef0))


### Refactoring

* retire superseded entrypoints and singleton reads ([#378](https://github.com/trustheader/trustheader/issues/378)) ([b58df03](https://github.com/trustheader/trustheader/commit/b58df03ce0e9b09d5131dcbf62d6bc55b4e6d699))
* retire unused relay submission helpers ([#398](https://github.com/trustheader/trustheader/issues/398)) ([6e0f8ee](https://github.com/trustheader/trustheader/commit/6e0f8eefd69538d31951b28cdb075d2b31a4825e))


### Documentation

* match the operator guide to the current MCP tools ([#403](https://github.com/trustheader/trustheader/issues/403)) ([dd24d8f](https://github.com/trustheader/trustheader/commit/dd24d8f50dff44ecb19b74adf0e1dde31554a106))
* refresh documentation for changes since d3f8a1b29ada ([#395](https://github.com/trustheader/trustheader/issues/395)) ([3a8c080](https://github.com/trustheader/trustheader/commit/3a8c080ea8a0d1587f308cb302e7ca1256212733))
* refresh documentation for changes since v1.2.5 ([#376](https://github.com/trustheader/trustheader/issues/376)) ([d3f8a1b](https://github.com/trustheader/trustheader/commit/d3f8a1b29ada2447f7c7d570cf6a45b131aea336))


### Build & CI

* bound browser dependency installation with a privileged timeout ([#365](https://github.com/trustheader/trustheader/issues/365)) ([910608b](https://github.com/trustheader/trustheader/commit/910608b9d844d6ee608dcf6de6c82bf1fd28ff51))
* **deps:** move the arm64 Compose job to ubuntu-26.04-arm ([#360](https://github.com/trustheader/trustheader/issues/360)) ([add069d](https://github.com/trustheader/trustheader/commit/add069dbecea6b52a244857a5b7e10a1268741c5))
* install matching Chromium in focused browser checks ([#396](https://github.com/trustheader/trustheader/issues/396)) ([37fe72f](https://github.com/trustheader/trustheader/commit/37fe72fce2cbbdabc03fdcbff34dad679e6e4df3))
* name the pinned repository-dispatch version ([#361](https://github.com/trustheader/trustheader/issues/361)) ([29acf42](https://github.com/trustheader/trustheader/commit/29acf421578ef7940c024873ff92fe2d45271263))


### Miscellaneous

* **deps:** update dependency minimatch to v11.0.30 ([#345](https://github.com/trustheader/trustheader/issues/345)) ([744f6b4](https://github.com/trustheader/trustheader/commit/744f6b408e2b9be26fe4affe9ac86f1c51e80172))
* **deps:** update dependency rknightion/.github to v1.69.10 ([#333](https://github.com/trustheader/trustheader/issues/333)) ([501c1e4](https://github.com/trustheader/trustheader/commit/501c1e40f35addee705536a9e7e241f996b3ab72))
* **deps:** update dependency rknightion/.github to v1.69.12 ([#334](https://github.com/trustheader/trustheader/issues/334)) ([f7a2ee8](https://github.com/trustheader/trustheader/commit/f7a2ee8957f9935fe2abfd2f4c87e5f60c5161fa))
* **deps:** update dependency rknightion/.github to v1.70.0 ([#393](https://github.com/trustheader/trustheader/issues/393)) ([aeb90b8](https://github.com/trustheader/trustheader/commit/aeb90b8ad47765f61f48ff6aa3c57b34eb760141))
* **deps:** update dependency workerd to v1.20261225.1 ([#346](https://github.com/trustheader/trustheader/issues/346)) ([dfe3f5f](https://github.com/trustheader/trustheader/commit/dfe3f5f7595ce940b206d9c78333c7ffa7acf674))
* **deps:** update non-major dependency updates ([#344](https://github.com/trustheader/trustheader/issues/344)) ([ee717f4](https://github.com/trustheader/trustheader/commit/ee717f4b5aa03cc7255077d6500a3b3aa738907f))
* **deps:** update non-major dependency updates ([#362](https://github.com/trustheader/trustheader/issues/362)) ([f5a99a2](https://github.com/trustheader/trustheader/commit/f5a99a2d06cc5090ae97e95738317bfb96f36c06))

## [1.2.5](https://github.com/trustheader/trustheader/compare/v1.2.4...v1.2.5) (2026-12-28)


### Performance

* check different registries in parallel in portfolio monitoring ([#331](https://github.com/trustheader/trustheader/issues/331)) ([805e94a](https://github.com/trustheader/trustheader/commit/805e94ada9bd6454be400a2deaa0eefbc55aef67))


### Miscellaneous

* **deps:** update dependency oxc-parser to ^0.165.0 ([#326](https://github.com/trustheader/trustheader/issues/326)) ([20bd990](https://github.com/trustheader/trustheader/commit/20bd990cf324bd05469c5f387d511b7031078812))
* **deps:** update dependency oxc-parser to v0.165.1 ([#330](https://github.com/trustheader/trustheader/issues/330)) ([2a9a4ef](https://github.com/trustheader/trustheader/commit/2a9a4efc049524e417c6f445ddb6ebf756d4ee30))

## [1.2.4](https://github.com/trustheader/trustheader/compare/v1.2.3...v1.2.4) (2026-12-28)


### Bug Fixes

* **processor:** keep portfolio monitoring within its daily budget ([#324](https://github.com/trustheader/trustheader/issues/324)) ([1a2e01d](https://github.com/trustheader/trustheader/commit/1a2e01d9575466e6c386072dcfb8b1b1cf56b90c))


### Documentation

* make self-hosting and local setup easier to find ([#315](https://github.com/trustheader/trustheader/issues/315)) ([d6c209b](https://github.com/trustheader/trustheader/commit/d6c209bc35a1b9fa7560b73305d01216f5f5c5d9))


### Miscellaneous

* **deps:** lock file maintenance ([#317](https://github.com/trustheader/trustheader/issues/317)) ([ce08a2d](https://github.com/trustheader/trustheader/commit/ce08a2d5ac83c526cd3d2baa9d5301305c2c4263))
* **deps:** update dependency knip to v6.59.0 ([#314](https://github.com/trustheader/trustheader/issues/314)) ([2d1beab](https://github.com/trustheader/trustheader/commit/2d1beabfa5ba0fdbd7530c72f1a7cec66dfadcb7))
* **deps:** update dependency rknightion/.github to v1.69.8 ([#312](https://github.com/trustheader/trustheader/issues/312)) ([0831538](https://github.com/trustheader/trustheader/commit/083153824c1c4fb7112399ebb3bb4816030a4510))
* **deps:** update non-major dependency updates to v10.3.0 ([#316](https://github.com/trustheader/trustheader/issues/316)) ([bb63825](https://github.com/trustheader/trustheader/commit/bb63825190086e0d10a86f7f27a1cad519559b7e))

## [1.2.3](https://github.com/trustheader/trustheader/compare/v1.2.2...v1.2.3) (2026-12-27)


### Bug Fixes

* **ingest:** pin Worker CPU limit and log inbound extraction timing ([#310](https://github.com/trustheader/trustheader/issues/310)) ([c4e9f50](https://github.com/trustheader/trustheader/commit/c4e9f50a4cacfb60cc1efae033f55c5ad8c603c5))


### Miscellaneous

* **deps:** update dependency rknightion/.github to v1.69.7 ([#309](https://github.com/trustheader/trustheader/issues/309)) ([f6723d0](https://github.com/trustheader/trustheader/commit/f6723d0eab068b2e4d0bba4afe2d7b9bee7ee72c))

## [1.2.2](https://github.com/trustheader/trustheader/compare/v1.2.1...v1.2.2) (2026-12-27)


### Miscellaneous

* **deps:** update dependency rknightion/.github to v1.69.5 ([#307](https://github.com/trustheader/trustheader/issues/307)) ([a92ff0b](https://github.com/trustheader/trustheader/commit/a92ff0bc4a981f32b117879226501ffb3bc346f7))

## [1.2.1](https://github.com/trustheader/trustheader/compare/v1.2.0...v1.2.1) (2026-12-27)


### Bug Fixes

* **client:** prefix alert edit labels and announce dynamic updates ([#305](https://github.com/trustheader/trustheader/issues/305)) ([7621402](https://github.com/trustheader/trustheader/commit/7621402c37615070e4d0161b4ce95693c0533466))
* **compose:** map SMTP overlay target port to SMTP_PORT ([#303](https://github.com/trustheader/trustheader/issues/303)) ([f0523a2](https://github.com/trustheader/trustheader/commit/f0523a2dcb130fb0137053b10c3a8da6e4be5400))


### Documentation

* refresh documentation for changes since ede714bd16d4 ([#297](https://github.com/trustheader/trustheader/issues/297)) ([384d042](https://github.com/trustheader/trustheader/commit/384d042d0107f92625131c9f3b0beed4034c6edf))


### Miscellaneous

* **deps:** update dependency workerd to v1.20261223.1 ([#300](https://github.com/trustheader/trustheader/issues/300)) ([9c133d5](https://github.com/trustheader/trustheader/commit/9c133d58e118cf189fbdc1c8b45092bb143c115a))
* **deps:** update rknightion/.github action to v1.69.1 ([#299](https://github.com/trustheader/trustheader/issues/299)) ([60d4ac9](https://github.com/trustheader/trustheader/commit/60d4ac909891a70819115d04b386ddeb0b262b3d))

## [1.2.0](https://github.com/trustheader/trustheader/compare/v1.1.8...v1.2.0) (2026-12-27)


### Features

* **alerts:** update delivery channels and scope store reads to alert routes ([#190](https://github.com/trustheader/trustheader/issues/190)) ([0e3f15b](https://github.com/trustheader/trustheader/commit/0e3f15ba3042a030257ec11c41ec908975a91699))
* **api:** enforce shared request-origin validation on authenticated mutating requests ([#277](https://github.com/trustheader/trustheader/issues/277)) ([f628ce4](https://github.com/trustheader/trustheader/commit/f628ce4a5b96acb5b6125e73dd378b18e1cbf4a7))
* **client:** add guided DMARC record editor to rollout and records pages ([#281](https://github.com/trustheader/trustheader/issues/281)) ([a02e504](https://github.com/trustheader/trustheader/commit/a02e504985c7ed63659f672ad7fc6c3907f32ddc))
* **domains:** make DNS host names copyable and expose optional provider DNS publication ([#275](https://github.com/trustheader/trustheader/issues/275)) ([2de586f](https://github.com/trustheader/trustheader/commit/2de586f84362a2f172bbc66fd6f8fddfbc6cd2a8))
* **hosted-spf:** add publication preview with explicit confirmation and expose staged exit ([#220](https://github.com/trustheader/trustheader/issues/220)) ([3dcffff](https://github.com/trustheader/trustheader/commit/3dcffffa82de522e55137c0511bf803ab0ffc8b3))
* inspect and replay one retained dead letter from Diagnostics ([#211](https://github.com/trustheader/trustheader/issues/211)) ([d6cde85](https://github.com/trustheader/trustheader/commit/d6cde85c7a4d2fd67031e17a7de207822ce38e69))
* inspect paged records from an aggregate report ([#198](https://github.com/trustheader/trustheader/issues/198)) ([fc75295](https://github.com/trustheader/trustheader/commit/fc75295e907d48c35b9650bd13493722f7ac4a2c))
* link assessment findings to the relevant policy screen ([#205](https://github.com/trustheader/trustheader/issues/205)) ([b9dd449](https://github.com/trustheader/trustheader/commit/b9dd4493e8df027806b61befc60a83499bea7a77))
* **security:** support generic OIDC sign-in for self-hosted deployments ([#289](https://github.com/trustheader/trustheader/issues/289)) ([2f59171](https://github.com/trustheader/trustheader/commit/2f59171a3259409c614be41bf4d25c6f255dfca9))
* **selfhost:** add IMAP mailbox polling, SMTP listener, and Cloudflare forwarding intake ([#290](https://github.com/trustheader/trustheader/issues/290)) ([4df1899](https://github.com/trustheader/trustheader/commit/4df18994b7a768a69b562dddedaafc918b5400c7))
* **tls:** add optional _smtp._tls DNS verification and empty-state setup guidance ([#235](https://github.com/trustheader/trustheader/issues/235)) ([7e06d8e](https://github.com/trustheader/trustheader/commit/7e06d8ebfe6c7244c0964307800c775eb2b09c25))
* **web:** add accessible filtering, sorting, and live summaries to domains and sources tables ([#271](https://github.com/trustheader/trustheader/issues/271)) ([d865042](https://github.com/trustheader/trustheader/commit/d865042102cd3beabc3d98e885df98b15cf26a33))
* **web:** add copy controls to rollout DNS records and SPF preview ([#250](https://github.com/trustheader/trustheader/issues/250)) ([05acc59](https://github.com/trustheader/trustheader/commit/05acc59f6c05b8b5ca3f908bfc0f7bdd53f7f854))
* **web:** support repeat-add and bounded multi-domain onboarding with per-domain outcomes ([#259](https://github.com/trustheader/trustheader/issues/259)) ([c25e9f2](https://github.com/trustheader/trustheader/commit/c25e9f2a8b3029bbfd4a3fbdf1694e6c3053332e))


### Bug Fixes

* **alerting:** responsive dark-mode alert emails with readable UTC timestamps and pluralised counts ([#263](https://github.com/trustheader/trustheader/issues/263)) ([955bed1](https://github.com/trustheader/trustheader/commit/955bed182482dfe14f992c6371c50a32151cee34))
* **alerts:** prevent late pre-rotation attempts from refreshing replaced destination summaries ([#257](https://github.com/trustheader/trustheader/issues/257)) ([f6979d3](https://github.com/trustheader/trustheader/commit/f6979d3995c598ecb53a80c631355d558e03ffcb))
* **alerts:** tolerate one missed ingest queue poll ([#204](https://github.com/trustheader/trustheader/issues/204)) ([3d8f6c3](https://github.com/trustheader/trustheader/commit/3d8f6c3f9034cc5210f4b08dda9244f11f0859c6))
* align email actions and navigation with the intended view ([#194](https://github.com/trustheader/trustheader/issues/194)) ([3e8c921](https://github.com/trustheader/trustheader/commit/3e8c9211d5600a805b44e76d2704a432e01772da))
* align report totals, deployment settings and admission events ([#184](https://github.com/trustheader/trustheader/issues/184)) ([0207c37](https://github.com/trustheader/trustheader/commit/0207c37c51b832a6edfbbe4e8b772e7d438cfe43))
* **api:** instruct resubmission when unqueued import fails ([#286](https://github.com/trustheader/trustheader/issues/286)) ([a687fc1](https://github.com/trustheader/trustheader/commit/a687fc16e808495cd815b2b77f3012409d5018d6))
* **bimi:** enforce shared destination URL policy for logo and certificate checks ([#279](https://github.com/trustheader/trustheader/issues/279)) ([22da2db](https://github.com/trustheader/trustheader/commit/22da2dbf4f2f92ff79ad9562fe50ea2e9339760d))
* **charts:** honour reduced motion, avoid ECharts teardown, add decals and keyboard legends ([#221](https://github.com/trustheader/trustheader/issues/221)) ([d24b109](https://github.com/trustheader/trustheader/commit/d24b109e48caa80d051f2e4767a142fc38509e82))
* **client:** announce status and restore visible keyboard focus ([#182](https://github.com/trustheader/trustheader/issues/182)) ([a86ac60](https://github.com/trustheader/trustheader/commit/a86ac60989aeefe815f7be4ca2951bb07a158d3e))
* **client:** retain report context and label navigation destinations ([#189](https://github.com/trustheader/trustheader/issues/189)) ([931bdde](https://github.com/trustheader/trustheader/commit/931bdde729c1790922af226469f139c606fc7043))
* **coordination:** resume interrupted alert evaluations with bounded idempotent retries ([#273](https://github.com/trustheader/trustheader/issues/273)) ([1f4d379](https://github.com/trustheader/trustheader/commit/1f4d3795b2fa8478463f1d8b1b0fea532ed1435a))
* **data:** use bounded message-count aggregation in alerting, assessment, export, and SPF readers ([#267](https://github.com/trustheader/trustheader/issues/267)) ([e474a21](https://github.com/trustheader/trustheader/commit/e474a219ff6072779ff4b839dac13328807d8fcc))
* **deps:** update dependency @m7kni/ui to v3.1.1 ([#173](https://github.com/trustheader/trustheader/issues/173)) ([c030a6c](https://github.com/trustheader/trustheader/commit/c030a6c7df5e25790c9ccaad66f9a9357550dad6))
* **deps:** update dependency @m7kni/ui to v3.2.0 ([#176](https://github.com/trustheader/trustheader/issues/176)) ([206b09a](https://github.com/trustheader/trustheader/commit/206b09ae48b58de021547cc803d8a915e1f78e3c))
* **deps:** update non-major dependency updates ([#208](https://github.com/trustheader/trustheader/issues/208)) ([9982f0e](https://github.com/trustheader/trustheader/commit/9982f0e834bd1928a6482d9de7299c44cc8d8e98))
* **deps:** update non-major dependency updates ([#255](https://github.com/trustheader/trustheader/issues/255)) ([413f05a](https://github.com/trustheader/trustheader/commit/413f05afd2d9899f3635a4c916bc69625397ad69))
* **diagnostics:** classify active zero-report domains as unknown and align domain throughput runbook ([#223](https://github.com/trustheader/trustheader/issues/223)) ([48fc785](https://github.com/trustheader/trustheader/commit/48fc7854b165ade0cf96d92ec4cf01d8f697b288))
* **observability:** add 5s abort timeout to direct OTLP exports ([#243](https://github.com/trustheader/trustheader/issues/243)) ([c6a72ee](https://github.com/trustheader/trustheader/commit/c6a72eedb495bfad1489f8042bac99c15918f34b))
* **observability:** omit db.namespace on Cloudflare database client spans for service graph naming ([#237](https://github.com/trustheader/trustheader/issues/237)) ([85b55d3](https://github.com/trustheader/trustheader/commit/85b55d3dd5cbbc409c3158aab18f61a62fd780c6))
* **policy:** validate Cloudflare API hostname via URL parser ([#294](https://github.com/trustheader/trustheader/issues/294)) ([353aff2](https://github.com/trustheader/trustheader/commit/353aff2bb80b4ee39d4935b6925ebc8caba60caa))
* **processor:** bound D1 maintenance scans and attribute discard-counter timeouts ([#284](https://github.com/trustheader/trustheader/issues/284)) ([16ea8a1](https://github.com/trustheader/trustheader/commit/16ea8a1e7f79c3e1d8e29a2aec44141fd0779d45))
* remediate Dockerfile and script code-scanning alerts ([#287](https://github.com/trustheader/trustheader/issues/287)) ([1f62497](https://github.com/trustheader/trustheader/commit/1f62497f67d4e97b85940075e569b047dafd0163))
* **reports:** scope alignment and source-volume charts to active reporter and period filters ([#261](https://github.com/trustheader/trustheader/issues/261)) ([f636783](https://github.com/trustheader/trustheader/commit/f636783ede1f2b271b5fc35b7b8cf748bdc955b9))
* **reports:** surface explicit restricted state and honest failure count for non-admin roles ([#231](https://github.com/trustheader/trustheader/issues/231)) ([ded1387](https://github.com/trustheader/trustheader/commit/ded13875d1b551b24a395a57d187f37bf28e4008))
* **reports:** surface pre-parse pending status and post-parse domain mismatch on manual import ([#239](https://github.com/trustheader/trustheader/issues/239)) ([7ca602a](https://github.com/trustheader/trustheader/commit/7ca602a133d6afea32902f89af05daa579aa045b))
* restore focus and label interactive views in the console ([#195](https://github.com/trustheader/trustheader/issues/195)) ([2c106cf](https://github.com/trustheader/trustheader/commit/2c106cfc8239ddf35f873ddd78aaae4124b9b0cc))
* **setup-journey:** filter first-report and mail-routing checks to live DMARC aggregate reports ([#222](https://github.com/trustheader/trustheader/issues/222)) ([f14607b](https://github.com/trustheader/trustheader/commit/f14607bc3e40768c6cac8736f8ef626498fcaeeb))
* show the test delivery outcome on the selected channel ([#199](https://github.com/trustheader/trustheader/issues/199)) ([baa5234](https://github.com/trustheader/trustheader/commit/baa5234267ae26ac35c2434912cbaf4292f6f332))
* **web:** declutter first-run overview and surface inbound enable action above evidence notes ([#265](https://github.com/trustheader/trustheader/issues/265)) ([a37ee70](https://github.com/trustheader/trustheader/commit/a37ee70effbb1b159e406d1f068294e9cb501d9d))


### Performance

* **api:** add lightweight GET /api/v1/viewer for non-overview pages ([#254](https://github.com/trustheader/trustheader/issues/254)) ([1fc1d7d](https://github.com/trustheader/trustheader/commit/1fc1d7d977baeed2ebc25b468e8735165d909be9))
* **assessment:** memoize SPF tree walk per assessment run ([#252](https://github.com/trustheader/trustheader/issues/252)) ([770a907](https://github.com/trustheader/trustheader/commit/770a9071ca4d2f3de0a5be242bc71a36079c7932))
* bound retained report reads per distinct page key ([#203](https://github.com/trustheader/trustheader/issues/203)) ([4c4dfae](https://github.com/trustheader/trustheader/commit/4c4dfae55b097626e35d668b897f93795e3c37d5))
* **d1:** index dmarc_row report order and replace past-end sort with covering probe ([#228](https://github.com/trustheader/trustheader/issues/228)) ([40ed8a1](https://github.com/trustheader/trustheader/commit/40ed8a19383266705dfde48bf54e408bd1be23d4))
* record incident observations in bounded batches ([#209](https://github.com/trustheader/trustheader/issues/209)) ([d864fdd](https://github.com/trustheader/trustheader/commit/d864fdd157303b1b913c148911a201f741f4ef75))


### Refactoring

* **api:** remove obsolete inbound assessability shims ([#244](https://github.com/trustheader/trustheader/issues/244)) ([e3f3977](https://github.com/trustheader/trustheader/commit/e3f397735287d2a04202c62f03568e2fa9d58b22))
* **diagnostics:** remove obsolete dual-read migration scaffolding ([#245](https://github.com/trustheader/trustheader/issues/245)) ([2314c76](https://github.com/trustheader/trustheader/commit/2314c76346aea925d96f0d6e3c8388552b430f2e))
* **observability:** remove retired Grafana no-report alert template ([#247](https://github.com/trustheader/trustheader/issues/247)) ([1ebbadf](https://github.com/trustheader/trustheader/commit/1ebbadf4f90a2de047159a377241c29a269f1fb2))
* **policy:** remove obsolete schema v1 identifier baseline branches ([#246](https://github.com/trustheader/trustheader/issues/246)) ([740854a](https://github.com/trustheader/trustheader/commit/740854a8fc77ec2650c99eb9ffc8da30dd276977))


### Documentation

* **operators:** align failure reporting guide with accepted central and per-zone ingest addresses ([#226](https://github.com/trustheader/trustheader/issues/226)) ([bb2cb5b](https://github.com/trustheader/trustheader/commit/bb2cb5b23b775b911e9743798e97dd6a2b25140e))
* **operators:** align Section 10 synthetic ingest checks with monitored domains and triage inspection ([#230](https://github.com/trustheader/trustheader/issues/230)) ([d50f4d3](https://github.com/trustheader/trustheader/commit/d50f4d328ca62167366e5fbd7e86dd640d4d8faa))
* refresh documentation for changes since 5d151324d442 ([#225](https://github.com/trustheader/trustheader/issues/225)) ([b7a5647](https://github.com/trustheader/trustheader/commit/b7a5647975e78cabec2edeaef993e25ac19e8e1d))
* refresh documentation for changes since 69b81b5694dc ([#200](https://github.com/trustheader/trustheader/issues/200)) ([5d15132](https://github.com/trustheader/trustheader/commit/5d151324d4429ff55ee48d95a6f2eb0b62b379ef))
* refresh documentation for changes since 7ec0c93d6c47 ([#269](https://github.com/trustheader/trustheader/issues/269)) ([b48bcd2](https://github.com/trustheader/trustheader/commit/b48bcd224102b3f285ddc338c2c3f7319007eb77))
* refresh documentation for changes since b48bcd224102 ([#291](https://github.com/trustheader/trustheader/issues/291)) ([ede714b](https://github.com/trustheader/trustheader/commit/ede714bd16d4e8ed9fa35613e30beac647cadc03))
* refresh documentation for changes since b7a5647975e7 ([#248](https://github.com/trustheader/trustheader/issues/248)) ([7ec0c93](https://github.com/trustheader/trustheader/commit/7ec0c93d6c47306a13d7e8c8289afa25ef92a93a))
* refresh documentation for changes since v1.1.8 ([#193](https://github.com/trustheader/trustheader/issues/193)) ([69b81b5](https://github.com/trustheader/trustheader/commit/69b81b5694dcb9fe46cab59d2e5ad82fa2a62e84))


### Build & CI

* **codeql:** bump hub workflows to v1.69.0 and exclude design/console-v2 ([#293](https://github.com/trustheader/trustheader/issues/293)) ([4f8f504](https://github.com/trustheader/trustheader/commit/4f8f504c4c884408615f375d5ae2e971519616bd))
* **compose:** add self-hosted Compose stack acceptance workflow ([#292](https://github.com/trustheader/trustheader/issues/292)) ([773a4bf](https://github.com/trustheader/trustheader/commit/773a4bfd47e1f2862d35cb2bfea1581d8c453322))
* enforce applicable checks and bound setup retries ([#197](https://github.com/trustheader/trustheader/issues/197)) ([8aeb74f](https://github.com/trustheader/trustheader/commit/8aeb74fc46d899ff2f47b1c78a0a15ca4e95b53a))
* isolate main builds and attach tested dependency evidence to releases ([#180](https://github.com/trustheader/trustheader/issues/180)) ([5e13fba](https://github.com/trustheader/trustheader/commit/5e13fbac64d83ea77d7f4a332700c3e42afc77b3))
* run operational alert queries in the required Docker job ([#186](https://github.com/trustheader/trustheader/issues/186)) ([ffc6867](https://github.com/trustheader/trustheader/commit/ffc6867f54906cfaa83cccf2f931caae63c2f995))


### Miscellaneous

* **deps:** update cloudflare toolchain ([#70](https://github.com/trustheader/trustheader/issues/70)) ([b33d518](https://github.com/trustheader/trustheader/commit/b33d5188f5f7cbeaff44fccf1f56bb5a987f72e4))
* **deps:** update dependency minimatch to v11.0.24 ([#174](https://github.com/trustheader/trustheader/issues/174)) ([17bf811](https://github.com/trustheader/trustheader/commit/17bf811c2bc91ccf6eba9594160b8a4f7cbf15c5))
* **deps:** update dependency minimatch to v11.0.26 ([#175](https://github.com/trustheader/trustheader/issues/175)) ([27f91be](https://github.com/trustheader/trustheader/commit/27f91be4d2238d45251be7ebf16bdc9f3e6f8d9a))
* **deps:** update dependency minimatch to v11.0.27 ([#177](https://github.com/trustheader/trustheader/issues/177)) ([b9f3e7c](https://github.com/trustheader/trustheader/commit/b9f3e7c4bc33e44cac2aed349f204f644577fbd8))
* **deps:** update dependency rknightion/.github to v1.65.1 ([#172](https://github.com/trustheader/trustheader/issues/172)) ([235b5aa](https://github.com/trustheader/trustheader/commit/235b5aa2f66df71d85de87d8b9e8470b08b55998))
* **deps:** update dependency rknightion/.github to v1.65.3 ([#187](https://github.com/trustheader/trustheader/issues/187)) ([f50817c](https://github.com/trustheader/trustheader/commit/f50817cdf3063999ae825691fb54cede4b1ac4be))
* **deps:** update dependency rknightion/.github to v1.67.1 ([#202](https://github.com/trustheader/trustheader/issues/202)) ([e15823f](https://github.com/trustheader/trustheader/commit/e15823fe0f2fd7703ae03c67ac7ac734e3b425a4))
* **deps:** update dependency rknightion/.github to v1.68.0 ([#234](https://github.com/trustheader/trustheader/issues/234)) ([e2d31b8](https://github.com/trustheader/trustheader/commit/e2d31b884bd7a51094c6fa0e247bf1703cce901e))
* **deps:** update non-major dependency updates ([#170](https://github.com/trustheader/trustheader/issues/170)) ([ddaec8c](https://github.com/trustheader/trustheader/commit/ddaec8cefdc0fabcca4adc7ae33957b613f0f388))
* **deps:** update non-major dependency updates ([#295](https://github.com/trustheader/trustheader/issues/295)) ([b042e43](https://github.com/trustheader/trustheader/commit/b042e430e883accc2ac86e9ab431863059a1ac78))
* **scripts:** remove orphaned wave 31 and closeout scripts ([#241](https://github.com/trustheader/trustheader/issues/241)) ([c38b571](https://github.com/trustheader/trustheader/commit/c38b57160675cf4cfb06a3bde712b98cc091c90a))
* **vended:** sync from rknightion/.github main ([#196](https://github.com/trustheader/trustheader/issues/196)) ([ec3b27c](https://github.com/trustheader/trustheader/commit/ec3b27cb34fbeb7506da632d2ae6365d0d2b247f))

## [1.1.8](https://github.com/trustheader/trustheader/compare/v1.1.7...v1.1.8) (2026-12-25)


### Bug Fixes

* **mta-sts:** check the policy host address before reading an existing policy ([#169](https://github.com/trustheader/trustheader/issues/169)) ([356d1d4](https://github.com/trustheader/trustheader/commit/356d1d49ce67902ef11610a90d9b2b4067fa85c6))


### Documentation

* refresh documentation for changes since v1.1.6 ([#167](https://github.com/trustheader/trustheader/issues/167)) ([a5d6ee1](https://github.com/trustheader/trustheader/commit/a5d6ee1cf1cdfb6217e7b12274a4a704b346cac8))


### Miscellaneous

* **deps:** update node.js to v26 ([#71](https://github.com/trustheader/trustheader/issues/71)) ([7ffdf1c](https://github.com/trustheader/trustheader/commit/7ffdf1ca61bf5c3cd3d62efff2b42360db298e7e))

## [1.1.7](https://github.com/trustheader/trustheader/compare/v1.1.6...v1.1.7) (2026-12-24)


### Bug Fixes

* **alerting:** bound failure-spike TLS queries and isolate errors ([#152](https://github.com/trustheader/trustheader/issues/152)) ([7cc9859](https://github.com/trustheader/trustheader/commit/7cc9859551b6fdf3ebf19c0021a0268e63dd67ce))
* **bimi:** harden SVG Tiny P/S validation and outbound HTTPS destination checks ([#162](https://github.com/trustheader/trustheader/issues/162)) ([84ccd82](https://github.com/trustheader/trustheader/commit/84ccd82d9db578205124596368f8cf4887930848))
* **compose:** require admin identities or open-bootstrap opt-in ([#158](https://github.com/trustheader/trustheader/issues/158)) ([da8e2bc](https://github.com/trustheader/trustheader/commit/da8e2bc30356fe4ac0c50aa5db31abc266fd2bd0))
* **ingest:** gate spoof observations and cap per-sender admission ([#159](https://github.com/trustheader/trustheader/issues/159)) ([474d412](https://github.com/trustheader/trustheader/commit/474d4126cc1bd81c98724a059645409465e48b14))
* **ingest:** harden header method lookup and linearize identity parsing ([#154](https://github.com/trustheader/trustheader/issues/154)) ([dbf08b5](https://github.com/trustheader/trustheader/commit/dbf08b5df98095228a1f2d7d0da79e96c9debbc9))
* **ingest:** use linear-time parsing for report headers and fields ([#157](https://github.com/trustheader/trustheader/issues/157)) ([1a66f69](https://github.com/trustheader/trustheader/commit/1a66f69c9bef1251a71093b972a0148480a26b6b))
* **lookalike:** advance CT candidate cursor past oversized and stalled responses ([#160](https://github.com/trustheader/trustheader/issues/160)) ([03adfe7](https://github.com/trustheader/trustheader/commit/03adfe7163e4d670978cabf0d9207072cd34289e))
* **reports:** cap oversized counts at ingest and saturate sums on read ([#155](https://github.com/trustheader/trustheader/issues/155)) ([08d0c1e](https://github.com/trustheader/trustheader/commit/08d0c1ef90bff0792ae4ae004e1591ea65bbda92))
* **sources:** require forward-confirmed PTR for domain source entities ([#156](https://github.com/trustheader/trustheader/issues/156)) ([4d09c20](https://github.com/trustheader/trustheader/commit/4d09c20cca21b4bff0d93cc5177741c03c3dd9e0))
* **tls:** saturate large session sums and truncate oversized analytics groups ([#153](https://github.com/trustheader/trustheader/issues/153)) ([a0066cb](https://github.com/trustheader/trustheader/commit/a0066cbc7c8d50ee5490bd6cb27b22f8d73b6121))
* **tls:** scope TLS-RPT deduplication by domain, provenance, and digest ([#161](https://github.com/trustheader/trustheader/issues/161)) ([710484f](https://github.com/trustheader/trustheader/commit/710484f70ec14daf1b729c0c929634400ef8e920))

## [1.1.6](https://github.com/trustheader/trustheader/compare/v1.1.5...v1.1.6) (2026-12-24)


### Bug Fixes

* **dns:** refuse a proof reservation made from an outdated read ([#150](https://github.com/trustheader/trustheader/issues/150)) ([856321c](https://github.com/trustheader/trustheader/commit/856321cc8401c6f8fa434c4dfbf6119a295f5748))

## [1.1.5](https://github.com/trustheader/trustheader/compare/v1.1.4...v1.1.5) (2026-12-24)


### Bug Fixes

* **alerting:** describe included domains and carried-forward findings accurately in daily digest ([#146](https://github.com/trustheader/trustheader/issues/146)) ([93ecabc](https://github.com/trustheader/trustheader/commit/93ecabc0b94867559b57dfbd9062d065dd544e63))
* **telemetry:** update registry manifest schema_url to trustheader/trustheader ([#147](https://github.com/trustheader/trustheader/issues/147)) ([fd62514](https://github.com/trustheader/trustheader/commit/fd625142c73ecf63e995be1b11e41602c1e80572))
* **usage:** use dated R2 Standard storage rates in usage estimate ([#145](https://github.com/trustheader/trustheader/issues/145)) ([74c6ecd](https://github.com/trustheader/trustheader/commit/74c6ecd655457c59ab5f9c03e272d59dea1f295c))

## [1.1.4](https://github.com/trustheader/trustheader/compare/v1.1.3...v1.1.4) (2026-12-23)


### Refactoring

* **alerting:** share chat quiet-since decoding ([#136](https://github.com/trustheader/trustheader/issues/136)) ([8a2bc3f](https://github.com/trustheader/trustheader/commit/8a2bc3f8667c20d1f46112ac2d5900e2af01a19f))
* **alerting:** share report population disclosure ([#137](https://github.com/trustheader/trustheader/issues/137)) ([9aa07bd](https://github.com/trustheader/trustheader/commit/9aa07bd052a1c4c2d84f249c2e654d42da327082))
* **api:** bind access and handlers to route declarations ([#134](https://github.com/trustheader/trustheader/issues/134)) ([24c7fe0](https://github.com/trustheader/trustheader/commit/24c7fe0f6f659e0f2a919eb823af9b296309cd16))
* **enrichment:** share reverse DNS confirmation loop ([#138](https://github.com/trustheader/trustheader/issues/138)) ([3ebcfef](https://github.com/trustheader/trustheader/commit/3ebcfef03ff79624cfc004c778b848e43c6da938))
* **ingest:** share tolerant IPv6 canonicalisation ([#139](https://github.com/trustheader/trustheader/issues/139)) ([86e04b3](https://github.com/trustheader/trustheader/commit/86e04b3ddd3fa4f105cda5a5b52ec98e7597d0c3))
* **processor:** put daily jobs in one table ([#133](https://github.com/trustheader/trustheader/issues/133)) ([2a4fbcf](https://github.com/trustheader/trustheader/commit/2a4fbcfaedf87366d7a2c5a92fa15d746f79f0e4))

## [1.1.3](https://github.com/trustheader/trustheader/compare/v1.1.2...v1.1.3) (2026-12-23)


### Bug Fixes

* **alerts:** alert once for each posture regression ([#130](https://github.com/trustheader/trustheader/issues/130)) ([b9e8680](https://github.com/trustheader/trustheader/commit/b9e8680a549679b1a41cfce46379b90f203df04a))
* **alerts:** alert once for each received message ([#124](https://github.com/trustheader/trustheader/issues/124)) ([9025417](https://github.com/trustheader/trustheader/commit/9025417098689bb844c70b0941f4a141fe7f5f91))
* **processor:** run a subject again after a restart interrupts it ([#126](https://github.com/trustheader/trustheader/issues/126)) ([5048366](https://github.com/trustheader/trustheader/commit/5048366ec74d54efac2259fe592cad04179bea53))

## [1.1.2](https://github.com/trustheader/trustheader/compare/v1.1.1...v1.1.2) (2026-12-23)


### Bug Fixes

* **alerts:** fire first-contact-surge when new senders spike ([#118](https://github.com/trustheader/trustheader/issues/118)) ([6ad98e8](https://github.com/trustheader/trustheader/commit/6ad98e8a6f0bf1508e93e149facd9de1e2dbb91e))
* **processor:** keep queued work scheduled after an interrupted run ([#120](https://github.com/trustheader/trustheader/issues/120)) ([32b1c39](https://github.com/trustheader/trustheader/commit/32b1c3927448b9ae70f3a3335eeafbffd8ad7577))

## [1.1.1](https://github.com/trustheader/trustheader/compare/v1.1.0...v1.1.1) (2026-12-23)


### Bug Fixes

* **release:** wait for the pinned version before judging the canary page ([#117](https://github.com/trustheader/trustheader/issues/117)) ([a861e70](https://github.com/trustheader/trustheader/commit/a861e7085e200e8875a93f4fd37bc472a6a05aac))

## [1.1.0](https://github.com/trustheader/trustheader/compare/v1.0.0...v1.1.0) (2026-12-23)


### Features

* **sources:** decide in bulk and work through new senders on Sources ([#92](https://github.com/trustheader/trustheader/issues/92)) ([88db4c1](https://github.com/trustheader/trustheader/commit/88db4c18dd59ba9ed4119585502fa2cd80c42a0b))


### Bug Fixes

* accept a domain written with a last dot everywhere the API asks for one ([#105](https://github.com/trustheader/trustheader/issues/105)) ([e8d728a](https://github.com/trustheader/trustheader/commit/e8d728a4fe32006f47a91222ba0006131464e928))
* **alerting:** describe each alert rule once and explain all of them in the console ([#102](https://github.com/trustheader/trustheader/issues/102)) ([3daefb1](https://github.com/trustheader/trustheader/commit/3daefb1b671f79ac4fd90f0d9fc3d6505c8f1f80))
* **alerting:** stop a chat limiter outage using up an alert's three tries ([#104](https://github.com/trustheader/trustheader/issues/104)) ([dbd74dc](https://github.com/trustheader/trustheader/commit/dbd74dc097627594f63ebffa34fedc6764df3f9f))
* **api:** put a size limit on every JSON request body ([#112](https://github.com/trustheader/trustheader/issues/112)) ([5eb2543](https://github.com/trustheader/trustheader/commit/5eb25434fb399e02aa24acdf027402f956d484bf))
* **api:** read request bodies through one bounded reader ([#106](https://github.com/trustheader/trustheader/issues/106)) ([e1d0c6c](https://github.com/trustheader/trustheader/commit/e1d0c6cf703836823fc825ff4c7215ac372b6025))
* **lockdown:** use one message count for the console check and the scheduled refresh ([#98](https://github.com/trustheader/trustheader/issues/98)) ([3e687db](https://github.com/trustheader/trustheader/commit/3e687dbf13e6cd1d9fa4d58c4f2d309ca31677d0))
* **processor:** run the twice-daily assessment schedule ([#116](https://github.com/trustheader/trustheader/issues/116)) ([bace13d](https://github.com/trustheader/trustheader/commit/bace13d7c4ccdbb769a1843f9c544ff0a06568d4))


### Refactoring

* **api:** give API handler modules one contract file ([#101](https://github.com/trustheader/trustheader/issues/101)) ([6a9285f](https://github.com/trustheader/trustheader/commit/6a9285fe62d1b88f0e8604e3596cbe83dcb632fb))
* check for dead code from what ships and delete what it finds ([#110](https://github.com/trustheader/trustheader/issues/110)) ([248e3aa](https://github.com/trustheader/trustheader/commit/248e3aad358f12fafff82d094ed415ccb18ee080))
* **console:** load data one way on the last twelve pages ([#115](https://github.com/trustheader/trustheader/issues/115)) ([2c582de](https://github.com/trustheader/trustheader/commit/2c582de63b9cdc0aa7d4bfb3f493f0f338bb32da))
* **console:** load data one way on twenty pages ([#109](https://github.com/trustheader/trustheader/issues/109)) ([2f6feae](https://github.com/trustheader/trustheader/commit/2f6feae7367afe0518132285ac858fae679b7e83))


### Documentation

* give each page one job and one reader ([#113](https://github.com/trustheader/trustheader/issues/113)) ([d90647d](https://github.com/trustheader/trustheader/commit/d90647d609d82439e94b5a58942fb08f3945bf13))


### Miscellaneous

* **vended:** sync from rknightion/.github main ([#82](https://github.com/trustheader/trustheader/issues/82)) ([3ce0b3b](https://github.com/trustheader/trustheader/commit/3ce0b3b9fdaf8b82c2ae94280cc9210296a5a0a7))

## [1.0.0](https://github.com/trustheader/trustheader/compare/v0.42.0...v1.0.0) (2026-12-22)


### ⚠ BREAKING CHANGES

* **sources:** use one set of words for source decisions ([#85](https://github.com/trustheader/trustheader/issues/85))

### Features

* **sources:** use one set of words for source decisions ([#85](https://github.com/trustheader/trustheader/issues/85)) ([7da6e12](https://github.com/trustheader/trustheader/commit/7da6e123409decf9b711c6d661e28d2ba0655ab4))


### Bug Fixes

* **security:** bound report structure and protect shared failure archives ([#90](https://github.com/trustheader/trustheader/issues/90)) ([19eb4c8](https://github.com/trustheader/trustheader/commit/19eb4c89883a2dbba17d874eb0867b8b769889a5))
* **security:** let a trusted report replace an untrusted duplicate ([#91](https://github.com/trustheader/trustheader/issues/91)) ([055fef6](https://github.com/trustheader/trustheader/commit/055fef6faf55e5a612f3432b37085ccadfccfc83))
* **sources:** follow named-source decisions in alerts and rollout readiness ([#83](https://github.com/trustheader/trustheader/issues/83)) ([ce35639](https://github.com/trustheader/trustheader/commit/ce3563927c48262bf76bf33aa609f245046ef83f))


### Miscellaneous

* **vended:** sync from rknightion/.github main ([#73](https://github.com/trustheader/trustheader/issues/73)) ([37eadd2](https://github.com/trustheader/trustheader/commit/37eadd2b8bf4ae8c6c943bf4b2572e74d6781d39))

## [0.42.0](https://github.com/trustheader/trustheader/compare/v0.41.2...v0.42.0) (2026-12-22)


### Features

* add experimental Docker Compose flavour on workerd (legacy-1006) ([911fb80](https://github.com/trustheader/trustheader/commit/911fb8080a98270fe6c97ed61c9a87bb1b11b637))


### Bug Fixes

* **dx:** set the local ingest recipient limit (legacy-1005) ([8670728](https://github.com/trustheader/trustheader/commit/86707284090a438ab4661822224fc0dbfb0260c7))
* refuse to resolve a deployment that still has placeholder values ([af83c72](https://github.com/trustheader/trustheader/commit/af83c729b85e7500443d7f5f1f30e986c16d2b84))


### Documentation

* describe TrustHeader as a public repository ([8f0225e](https://github.com/trustheader/trustheader/commit/8f0225e26644ee987147d4e05b979becc4ae75cf))


### Build & CI

* dispatch documentation builds to trustheader/docs ([c3db5e2](https://github.com/trustheader/trustheader/commit/c3db5e2f49c5f8810650baa35f26c63bbfca32ae))
* run on hosted runners and stop deploying production here ([c04c565](https://github.com/trustheader/trustheader/commit/c04c565e356c66d268d6f71cabd3582ab1b1e38e))
* skip the public-only sensors openly while private ([522caf4](https://github.com/trustheader/trustheader/commit/522caf459a504d23e38feb8295788977cd1952ef))


### Miscellaneous

* check public identifiers without a baseline ([cb0a291](https://github.com/trustheader/trustheader/commit/cb0a291f779f31ae1eb501c8972b3adda731508e))
* **deps:** update dependency @vitejs/plugin-react to v6.4.0 (legacy-995) ([720f9a6](https://github.com/trustheader/trustheader/commit/720f9a60e644706049675b0b57bfe29b9ac2c483))
* **deps:** update dependency rknightion/.github to v1.54.1 (legacy-993) ([5a4b99a](https://github.com/trustheader/trustheader/commit/5a4b99a790e9722e417766ab117101047e001150))
* **deps:** update dependency rknightion/.github to v1.54.2 (legacy-994) ([328f357](https://github.com/trustheader/trustheader/commit/328f3570501c1fcfdaa2b9d78efd8bf571d24b96))
* **deps:** update non-major dependency updates (legacy-990) ([b1e1383](https://github.com/trustheader/trustheader/commit/b1e13838730977961e6b912b6ead8e7aba334323))
* **vended:** sync from rknightion/.github main (legacy-991) ([cf5fc08](https://github.com/trustheader/trustheader/commit/cf5fc08ea83602959ff46f6cd6d1a242f26a7455))

## [0.41.2](https://github.com/trustheader/trustheader/compare/v0.41.1...v0.41.2) (2026-12-21)


### Bug Fixes

* **deps:** update non-major dependency updates
* **deps:** update non-major dependency updates
* **deps:** update non-major dependency updates


### Documentation

* keep architecture diagram labels readable in dark mode
* keep project-specific checks and remove repeated instructions
* optimise GitHub README and visuals for discoverability


### Build & CI

* **deps:** update cloudflare toolchain to wrangler 4.173.1
* dispatch focused Vitest checks on pushed refs
* drop unused release-please token grants


### Miscellaneous

* **deps:** hold @cloudflare/vite-plugin below 2
* **deps:** hold vitest below 5 until the Workers pool supports it
* **deps:** lock file maintenance
* **deps:** lock file maintenance
* **deps:** pin @cloudflare/vite-plugin to the locked 1.72.2
* **deps:** update dependency fast-check to v5
* **deps:** update dependency fast-check to v5.0.1
* **deps:** update dependency knip to v6.56.2
* **deps:** update dependency knip to v6.57.0
* **deps:** update dependency miniflare to v5.20261210.1
* **deps:** update dependency miniflare to v5.20261216.0
* **deps:** update dependency miniflare to v5.20261217.0
* **deps:** update dependency miniflare to v5.20261217.1
* **deps:** update dependency minimatch to v11.0.15
* **deps:** update dependency minimatch to v11.0.16
* **deps:** update dependency minimatch to v11.0.18
* **deps:** update dependency minimatch to v11.0.19
* **deps:** update dependency node to v26
* **deps:** update dependency rknightion/.github to v1.50.1
* **deps:** update dependency rknightion/.github to v1.50.3
* **deps:** update dependency rknightion/.github to v1.50.4
* **deps:** update dependency rknightion/.github to v1.50.5
* **deps:** update dependency rknightion/.github to v1.51.0
* **deps:** update dependency rknightion/.github to v1.52.0
* **deps:** update dependency rknightion/.github to v1.52.3
* **deps:** update dependency typescript to v7.1.2
* **deps:** update dependency undici to v8
* **deps:** update dependency ws to v8.23.3
* **deps:** update googleapis/release-please-action action to v5.0.4
* **deps:** update non-major dependency updates
* **deps:** update non-major dependency updates
* **deps:** update non-major dependency updates
* **deps:** update non-major dependency updates
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main

## [0.41.1](https://github.com/trustheader/trustheader/compare/v0.41.0...v0.41.1) (2026-12-14)


### Bug Fixes

* **web:** use the page heading style for lookalike certificates


### Documentation

* mark the previous console styling as historical

## [0.41.0](https://github.com/trustheader/trustheader/compare/v0.40.2...v0.41.0) (2026-12-13)


### Features

* **alerting:** trigger evaluation on new evidence and track key health
* **console:** navigate in place and load report surfaces on demand
* **inbound:** add opt-in Graph header ingestion and chat setup guidance
* **mcp:** upgrade MCP server with diagnostic detail, pagination, rate limiting, and investigation tools
* **onboarding:** admit per-zone reports and detect DNS changes
* **posture:** refresh SPF, check mark certificates and triage lookalikes
* **ui:** adopt Orbit for analytics, domain detail and report states


### Bug Fixes

* **alerting:** fix Slack/Teams rate ceiling, digest carry-forward, alert accuracy, and templates
* **api:** enforce report permissions and bound D1 queries
* **assessment:** restore scheduled checks and recover stale DNS locks
* **frontend:** restore @m7kni/ui styles, CSS layers, flows, and DX
* **ingest:** preserve accepted reports and repair TLS intake


### Documentation

* **dx:** fix docs strict build, align v0.40.2 docs, fix bootstrap, lockfile test, and telemetry names
* show a valid JSON array for local alert hosts


### Security

* **ingest:** fix ZIP/GZIP fflate OOM bypass, Auth-Results ReDoS, and XML DOCTYPE scoping


### Miscellaneous

* **deps:** update non-major dependencies and reformat for Biome 2.6.11

## [0.40.2](https://github.com/trustheader/trustheader/compare/v0.40.1...v0.40.2) (2026-12-12)


### Bug Fixes

* **incidents:** ensure parent source row before clustering spoof incidents
* **ingest:** reject extraction failures via SMTP and guard alert rate
* **processor:** bound daily lookalike budget, handle RDAP 429s, and tolerate queue skew
* **testing:** raise Miniflare timeout in retention-throughput and exclude codex/ from test:unit


### Miscellaneous

* **deps:** update dependency rknightion/.github to v1.49.0
* **deps:** update non-major dependency updates
* **vended:** sync from rknightion/.github main

## [0.40.1](https://github.com/trustheader/trustheader/compare/v0.40.0...v0.40.1) (2026-12-10)


### Bug Fixes

* **deps:** update non-major dependency updates and the lockfile package count
* **otel:** migrate peer.service to service.peer.name and remove Weaver exemption
* **release:** require browser-stable version-affinity expressions in canary verify


### Build & CI

* **release:** stage Worker rollout at 10% canary with auto-rollback


### Security

* **test:** add seeded-fault gate for authz and privacy boundaries


### Miscellaneous

* **deps:** update non-major dependency updates
* **deps:** update non-major dependency updates
* **deps:** update non-major dependency updates
* **deps:** update non-major dependency updates
* **lint:** migrate unused-declarations to knip v6 and tighten biome
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main

## [0.40.0](https://github.com/trustheader/trustheader/compare/v0.39.2...v0.40.0) (2026-12-08)


### Features

* **release:** require a processed synthetic ingest receipt

## [0.39.2](https://github.com/trustheader/trustheader/compare/v0.39.1...v0.39.2) (2026-12-08)


### Bug Fixes

* **processor:** degrade daily runs with missing lookalike supplements


### Documentation

* **ci:** calibrate the recorded CI wait budget

## [0.39.1](https://github.com/trustheader/trustheader/compare/v0.39.0...v0.39.1) (2026-12-08)


### Bug Fixes

* **console:** use plain language for operator decisions
* **observability:** require two daily retention backlog samples


### Documentation

* pin inbound copy deduplication to v0.39.0

## [0.39.0](https://github.com/trustheader/trustheader/compare/v0.38.0...v0.39.0) (2026-12-08)


### Features

* **alerts:** organise rules and improve editor feedback
* **domains:** suggest sending intent from observed mail
* **evidence:** lead with counts and per-domain controls
* **observability:** alert when operational signals stall
* **observability:** report daily and queue outcomes
* **overview:** show what changed and what needs attention
* **release:** print an offline release recovery plan
* **rollout:** review enforcement one domain at a time


### Bug Fixes

* **assessment:** bound cache waits and disclose failed attempts
* **console:** make dense evidence lists easier to scan
* **console:** make operator lists fit phone widths
* **domains:** keep domain navigation and DNS evidence together
* **ingest:** bound inbound attachment discard work
* **ingest:** deduplicate evidence from the same journal original
* **ingest:** report bounded discard diagnostic details
* **observability:** emit ingest outcomes and label production metrics
* **observability:** query production ingest diagnostics
* **policy:** label unbaselined history without changing enforcement
* **processor:** isolate daily jobs with per-job deadlines
* **rdap:** wake for expiry and dispatch concurrent registration changes
* **release:** time and fail fast on local database restore
* **ui:** make form errors actionable without moving the submit button


### Performance

* **retention:** batch archive leases and measure throughput
* **storage:** index global archive ownership lookups


### Documentation

* **operations:** align inbound and worker exposure guidance


### Miscellaneous

* **deps:** update dependency rknightion/.github to v1.45.2

## [0.38.0](https://github.com/trustheader/trustheader/compare/v0.37.3...v0.38.0) (2026-12-08)


### Features

* **observability:** provision TrustHeader in Grafana


### Bug Fixes

* **ingest:** discard delivery status notifications before admission
* **observability:** classify and redact processor failures
* **policy:** scan dangling symbolic link text
* **release:** retry transient post-create read-back


### Performance

* **db:** bound monitored-domain delete cascades


### Build & CI

* **ci:** declare miniflare as a direct dev dependency
* gate production success on the read-only browser smoke


### Miscellaneous

* **deps:** update non-major dependency updates

## [0.37.3](https://github.com/trustheader/trustheader/compare/v0.37.2...v0.37.3) (2026-12-07)


### Bug Fixes

* **policy:** allow public lockfile hostnames in identifier scan
* **release:** report resolver and fall back on refused NS query in readiness probe
* **security:** assert MCP Worker exposure boundary and fix operator doc


### Performance

* **db:** bound remaining domain-delete cascade and update triggers


### Miscellaneous

* **release:** retire staging environment and move D1 gates to CI

## [0.37.2](https://github.com/trustheader/trustheader/compare/v0.37.1...v0.37.2) (2026-12-06)


### Bug Fixes

* bound the cost of removing a domain with long snapshot history


### Documentation

* remove the retired synthetic reporter rig guide

## [0.37.1](https://github.com/trustheader/trustheader/compare/v0.37.0...v0.37.1) (2026-12-06)


### Bug Fixes

* **ci:** use plain DNS in the production readiness probe
* **coordination:** give an assessment a lease long enough for a cold DNS cache
* **coordination:** log where an assessment chunk's time goes
* **coordination:** stop a failing subject from starving the tenant queue
* **deps:** pin ws to 8.23.1 for GHSA-37g9-w4hg-h9qr
* **deps:** update non-major dependency updates
* make monitored domain removal succeed for long-lived domains
* seed the MTA-STS history row with the current publication time


### Documentation

* **loop:** align LOOP.md landing rules and add ci-budget
* use open issues labelled ready as the queue


### Build & CI

* run medium jobs on the ci-fleet-x64-medium pool
* split static and heavy gates, skip heavy on docs PRs, and drop ready_for_review


### Miscellaneous

* **deps:** update cloudflare toolchain
* **deps:** update dependency rknightion/.github to v1.42.4
* **deps:** update dependency rknightion/.github to v1.42.5
* LOOP.md leaves the gate to hosted CI
* **orca:** add orca.yaml and .worktreeinclude for worktree setup
* **renovate:** bump the pins the security sensor test asserts
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main

## [0.37.0](https://github.com/trustheader/trustheader/compare/v0.36.0...v0.37.0) (2026-11-29)


### Features

* **observability:** environment on every Worker and in-code client spans; native traces off


### Bug Fixes

* **deps:** clear the npm advisory audit
* **observability:** call RPC stub methods with Reflect.apply
* **observability:** instrument bindings by configured name, not by shape
* **policy:** scan a symbolic link as its link text in the public identifier check


### Documentation

* cut over to GitHub issues
* move the Backlog.md board documents to .github/tracker/history
* publish canonical agent documents
* publish canonical agent documents
* remove the frozen Backlog.md board and commit the complete id map


### Build & CI

* move the ac-evidence check to rknightion/.github v1.34.1
* restrict downstream subscriptions to main
* run PR metadata checks in their own workflow so body edits do not restart CI
* run the gate and the staging deploy on the Zoomies runner fleet
* run the gate, release maintenance and the docs-sync trigger on the runner fleet
* run the production deploy and the evidence workflows on the runner fleet
* trim repeated CI work (fleet CI review)
* wire the GitHub issue tracker tools, evidence check and zizmor


### Miscellaneous

* add Cursor Cloud environment
* remove the .cursor folder
* remove the retired fan-out/wave loop protocol
* retire legacy review configuration
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main
* **vended:** sync from rknightion/.github main

## [0.36.0](https://github.com/trustheader/trustheader/compare/v0.35.2...v0.36.0) (2026-10-12)


### Features

* publish reviewed incident annotation and action candidate


### Bug Fixes

* **alerts:** warn when enabled rules have no delivery channel
* bound selector history insert maintenance
* constrain long assessment titles without clipping page overflow
* count direct retention mutations across cascades
* derive reporter coverage health from live receipts
* hide speculative DKIM selector misses
* **incidents:** expose explicit shipping action routes
* **ingest:** track slow inbound counters off the critical path
* integrate enrollment API test response types and schema
* keep inbound counters fail-open in background
* keep known-zero diagnostics counters neutral
* make rollout guidance reflect policy and sender evidence
* **policy:** align public identifier scan with checked-out history
* **policy:** match local identifier scans to hosted main scope
* **policy:** recognize closed lifecycle ALTER and documentation namespaces
* prepare registrable-domain RDAP and response classification
* preserve search navigation and match source organization and PTR
* **verify:** read the RDAP verifier's Grafana origin and token file from the environment


### Refactoring

* prepare lazy PSL loading at RDAP call sites


### Documentation

* **loop:** trim three LOOP.md lines the ruleset and confirm rule already cover
* record basic-read Graph header proof and bounded connector proposal


### Build & CI

* wire post-release RDAP observation verification

## [0.35.2](https://github.com/trustheader/trustheader/compare/v0.35.1...v0.35.2) (2026-10-11)


### Bug Fixes

* bug bash fixes for overview origins, record drift, score change, probe shutdown


### Documentation

* publish canonical agent documents

## [0.35.1](https://github.com/trustheader/trustheader/compare/v0.35.0...v0.35.1) (2026-10-08)


### Bug Fixes

* **deps:** patch sharp and source-map-js advisories
* **deps:** pin patched undici within the current toolchain
* **deps:** restore patched undici with exact reviewed lock identity
* **inbound:** disclose that journal-report routes miss enforcing senders
* **inbound:** keep Google's header.i DKIM signer and pin real Google header shapes
* **inbound:** read Microsoft journal-route verdicts in the provider dialect
* **policy:** stop reporting RFC 8601 ptype.property names as hostnames
* **smtp-probe:** let the probe container sleep between probes


### Documentation

* **agents:** drop stale history, cached facts and restated global rules
* distinguish protected production routes from tracked app routes
* **loop:** adopt the lean LOOP.md and point at the loop contract
* **loop:** declare main's known-red baseline and its owning task
* **loop:** run just test and just build as separate local gate steps
* **loop:** use the Grafana stack slug in LOOP.md
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* record blocked production capture preflight
* record loop105 production capture of the Microsoft journal route


### Miscellaneous

* record loop task execution and close dry-run acceptance debt
* retain reviewed identifiers for the patched lockfile

## [0.35.0](https://github.com/trustheader/trustheader/compare/v0.34.9...v0.35.0) (2026-09-28)


### Features

* **inbound:** per-channel assessability API, score and console (MSS-0445)
* **inbound:** per-channel assessability storage and processor writes (MSS-0445)


### Bug Fixes

* **inbound:** clear stale route quality on failed reads (MSS-0445)
* **inbound:** fail closed on correspondent quality fallback (MSS-0445)
* **inbound:** fail closed on correspondent quality fallback (MSS-0445)
* **inbound:** make singleton quality replay deterministic (MSS-0445)
* **inbound:** return complete quality shape for legacy signal repositories (MSS-0445)
* **inbound:** validate partial-channel eligibility conservatively (MSS-0445)

## [0.34.9](https://github.com/trustheader/trustheader/compare/v0.34.8...v0.34.9) (2026-09-28)


### Bug Fixes

* **inbound:** collapse non-approved header runs in capture structure


### Documentation

* amend MSS-0188 relay AC to the route-accurate clause, drop MSS-0314 from loop94
* keep API route guidance clear of identifier false positive
* **loop:** record the production D1 name and wrangler refresh traps
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* record loop100 browser, API-route and worktree traps in LOOP.md
* record loop93 traps and loop94 owner decisions
* record loop93 website and domain attach acceptance
* record loop99 capture, gate and browser traps in LOOP.md
* record loop99 Google header survival evidence
* retain loop93 rig security review park


### Miscellaneous

* gitignore .pi/ for loop-pi runs [skip ci]

## [0.34.8](https://github.com/trustheader/trustheader/compare/v0.34.7...v0.34.8) (2026-09-26)


### Documentation

* record loop92 docs Worker rename and shell removal
* record loop92 staging rebuild, rig and toolchain evidence
* record loop92 traps, amend MSS-0353 AC7, add MSS-0444

## [0.34.7](https://github.com/trustheader/trustheader/compare/v0.34.6...v0.34.7) (2026-09-26)


### Documentation

* publish canonical agent documents
* publish canonical agent documents
* record loop91 noon and release evidence


### Miscellaneous

* **deps:** update cloudflare toolchain with regenerated Worker types
* stop tracking machine-local codex/ artefacts

## [0.34.6](https://github.com/trustheader/trustheader/compare/v0.34.5...v0.34.6) (2026-09-26)


### Bug Fixes

* sweep unreachable export payloads after pending writes


### Documentation

* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* record Loop 91 noon checkpoint


### Miscellaneous

* record loop 90 closeout parks
* record loop 90 preflight parks
* retain approved Cloudflare toolchain lockfile identifiers

## [0.34.5](https://github.com/trustheader/trustheader/compare/v0.34.4...v0.34.5) (2026-09-24)


### Bug Fixes

* guard staging fixture teardown on setup attempt


### Documentation

* reconcile Loop 88 task outcomes
* record Loop 89 task evidence and noon control criteria


### Miscellaneous

* pause Renovate for Loop 89 staging recreate

## [0.34.4](https://github.com/trustheader/trustheader/compare/v0.34.3...v0.34.4) (2026-09-24)


### Bug Fixes

* restore Renovate and empty staging selector preflight


### Miscellaneous

* pause Renovate for C4b staging recreate window
* recreate staging Workers under product resource names

## [0.34.3](https://github.com/trustheader/trustheader/compare/v0.34.2...v0.34.3) (2026-09-24)


### Documentation

* publish canonical agent documents

## [0.34.2](https://github.com/trustheader/trustheader/compare/v0.34.1...v0.34.2) (2026-09-23)


### Documentation

* record Wave 87 delivery and precise parks

## [0.34.1](https://github.com/trustheader/trustheader/compare/v0.34.0...v0.34.1) (2026-09-23)


### Bug Fixes

* repair export deletion, spam check request, and CT supplement


### Documentation

* reconcile Wave 86 task evidence
* record Wave 87 preparation findings and owner decisions


### Miscellaneous

* constrain compiler API alias and record Wave 87 preflight
* **deps:** update cloudflare toolchain
* **deps:** update dependency typescript to v7
* retain approved Cloudflare toolchain lockfile identifiers
* retain approved combined lockfile history
* retain approved TypeScript lockfile history

## [0.34.0](https://github.com/trustheader/trustheader/compare/v0.33.0...v0.34.0) (2026-09-23)


### Features

* bound and align scheduled export claims


### Bug Fixes

* accept observed DNS delete result and observe staging browser failures
* **deps:** update non-major dependency updates
* paginate DNS and CT lookups without partial success


### Documentation

* close Renovate first-PR proof
* publish canonical agent documents
* record Wave 85 export review park
* record Wave 85 retention and integration findings
* record Wave 85 rig preflight park
* record Wave 85 spam-check browser park


### Miscellaneous

* clarify MSS-0435 capture credential
* **deps:** update actions/checkout action to v7
* **deps:** update actions/setup-node action to v7
* **deps:** update actions/setup-node action to v7
* **deps:** update actions/upload-artifact action to v7
* **deps:** update actions/upload-artifact action to v7
* **deps:** update cloudflare toolchain
* **deps:** update rknightion/.github action to v1.23.0
* pause Renovate for Wave 86 C4b window
* record wave 86 owner decisions and corrections

## [0.33.0](https://github.com/trustheader/trustheader/compare/v0.32.1...v0.33.0) (2026-09-23)


### Features

* seed staging corpus before browser proof


### Bug Fixes

* align spam check with recorded upstream contract
* parse remote D1 seed file summary


### Documentation

* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* publish canonical agent documents
* reconcile Wave 83 task outcomes
* reconcile wave 84 task outcomes
* record wave 83 proof parks


### Miscellaneous

* hold Cloudflare toolchain updates out of Renovate automerge
* open Renovate PRs immediately
* reconcile wave 79 tracker
* record wave 80 outcomes
* record wave 80 owner decisions and corrections
* record wave 81 owner decisions for MSS-0353, MSS-0188 and MSS-0317
* record wave 81 procedure evidence
* record Wave 82 outcomes
* record wave 82 owner decisions and untrack wave 81 campaign artifacts
* record wave 83 owner decisions and wave 82 park corrections
* record wave 84 owner decisions and new tasks
* record wave 85 owner decisions and corrections


### Reverts

* withdraw failed staging seed

## [0.32.1](https://github.com/trustheader/trustheader/compare/v0.32.0...v0.32.1) (2026-09-22)


### Miscellaneous

* configure grouped Renovate updates
* record wave 79 owner decisions and wave 78 park corrections

## [0.32.0](https://github.com/trustheader/trustheader/compare/v0.31.0...v0.32.0) (2026-09-22)


### Features

* add retry controls to client reads
* prepare isolated staging recreation


### Bug Fixes

* align diagnostics measurement scope
* bootstrap renamed staging workers without routes
* defer staging resource rename until cutover
* integrate documentation policy checks
* key identifier history by path
* migrate identifier baseline to path keys
* **policy:** baseline the moved MSS-0297 tracker blob


### Documentation

* account for navigation coverage
* add MTA-STS enforcement guide
* complete configuration reference
* explain summaries and evidence exports
* publish inbound admission limits
* reconcile shipped capability status
* record wave 77 outcomes
* record wave 78 owner decisions and new tasks
* wire navigation and drift checks


### Miscellaneous

* reconcile wave 78 tracker

## [0.31.0](https://github.com/trustheader/trustheader/compare/v0.30.7...v0.31.0) (2026-09-21)


### Features

* support first-time MTA-STS enforcement


### Bug Fixes

* harden inbound routing and deployed browser recovery
* keep protected deployment config out of logs
* make managed records proof deterministic
* **policy:** baseline the edited alert channel test blob
* use absolute application URL in alert and digest email links


### Documentation

* publish canonical agent documents
* record wave 77 owner decisions and new tasks


### Miscellaneous

* record wave 76 outcomes

## [0.30.7](https://github.com/trustheader/trustheader/compare/v0.30.6...v0.30.7) (2026-09-21)


### Documentation

* record wave 76 owner decisions and new staging tasks
* unpark MSS-0410 after release token widening


### Miscellaneous

* **backlog:** record wave 75 parks

## [0.30.6](https://github.com/trustheader/trustheader/compare/v0.30.5...v0.30.6) (2026-09-21)


### Documentation

* close wave 73 tasks
* reconcile wave 74 live evidence
* record wave 75 owner decisions for MSS-0353, MSS-0386 and MSS-0410
* track remaining owner domain onboarding

## [0.30.5](https://github.com/trustheader/trustheader/compare/v0.30.4...v0.30.5) (2026-09-20)


### Bug Fixes

* **release:** probe canonical public route in multi-domain config


### Miscellaneous

* **policy:** record readiness probe history

## [0.30.4](https://github.com/trustheader/trustheader/compare/v0.30.3...v0.30.4) (2026-09-20)


### Bug Fixes

* **ci:** provision Node for the result aggregate
* **console:** repair four colour utilities that name no theme token
* **console:** tone the spam-check error panel as a failure


### Refactoring

* **console:** route the callout idiom through one builder


### Documentation

* reconcile Wave 72 deferred lanes
* record MSS-0409 findings and the open browser-evidence gap


### Build & CI

* restore split deployment pipeline
* run actionlint on the self-hosted runner

## [0.30.3](https://github.com/trustheader/trustheader/compare/v0.30.2...v0.30.3) (2026-09-20)


### Bug Fixes

* apply MTA-STS coordinator migration

## [0.30.2](https://github.com/trustheader/trustheader/compare/v0.30.1...v0.30.2) (2026-09-20)


### Bug Fixes

* serialize MTA-STS publication


### Documentation

* park Wave 72 blocked lanes
* point MSS-0409 at the console-design-refresh branch
* reconcile Wave 72 external evidence


### Build & CI

* split deployment from repository gate


### Miscellaneous

* refresh identifier baseline


### Reverts

* restore release pipeline for MSS-0401

## [0.30.1](https://github.com/trustheader/trustheader/compare/v0.30.0...v0.30.1) (2026-09-20)


### Documentation

* close Wave 71 delivery evidence
* re-scope MSS-0353 and select wave 72
* track console design system conformance

## [0.30.0](https://github.com/trustheader/trustheader/compare/v0.29.0...v0.30.0) (2026-09-19)


### Features

* serve bounded diagnostics projection


### Bug Fixes

* preserve diagnostics measurement contract


### Miscellaneous

* refresh identifier history baseline
* refresh identifier history baseline

## [0.29.0](https://github.com/trustheader/trustheader/compare/v0.28.4...v0.29.0) (2026-09-19)


### Features

* **diagnostics:** maintain daily counter projection with dual-read (MSS-0406)
* **mta-sts:** prepare parity with an incumbent enforce policy before first publication (MSS-0403)


### Bug Fixes

* **api:** accept bodyless diagnostics rebuild
* **policy:** classify source literals accurately (MSS-0139)


### Performance

* **diagnostics:** bound the incumbent totals query (MSS-0406)


### Documentation

* reconcile Wave 70 task evidence
* reconcile wave70 evidence and wave71 design boundary


### Miscellaneous

* **backlog:** correct Wave 69 verification mapping
* **backlog:** finalize MSS-0404
* **backlog:** finish Wave 67 reconciliation
* **backlog:** reconcile Wave 66 outcomes
* **backlog:** reconcile Wave 67 tasks
* **backlog:** record MSS-0406 staging budget finding and owner fallback
* **backlog:** record owner decisions for MSS-0353, MSS-0403 and MSS-0406
* **backlog:** record Wave 68 park state
* **backlog:** record Wave 69 outcomes
* **ci:** raise the diagnostics dual-read rows-read ceiling (MSS-0406)
* **policy:** record authorised identifier history for MSS-0406
* **policy:** record authorised tracker history (MSS-0139)
* **policy:** record MSS-0406 identifier history
* **policy:** refresh identifier history
* **policy:** regenerate identifier baseline (MSS-0139)

## [0.28.4](https://github.com/trustheader/trustheader/compare/v0.28.3...v0.28.4) (2026-09-17)


### Bug Fixes

* **diagnostics:** reduce totals read cost (MSS-0404)
* **policy:** distinguish source member access


### Documentation

* close MSS-0402 after production proof
* publish canonical agent documents


### Build & CI

* unblock diagnostics rows-read budget and open parity work


### Miscellaneous

* park wave 64 blocked tasks

## [0.28.3](https://github.com/trustheader/trustheader/compare/v0.28.2...v0.28.3) (2026-09-16)


### Documentation

* close MSS-0400 after production release
* correct the service-token reachability finding and open MSS-0402
* publish canonical agent documents
* reconcile production MTA-STS row counts
* record the non-browser authenticated write path and correct the MSS-0400 release read-back
* sync wave reliability and worktree contracts


### Miscellaneous

* refresh identifier history baseline

## [0.28.2](https://github.com/trustheader/trustheader/compare/v0.28.1...v0.28.2) (2026-09-15)


### Bug Fixes

* key MTA-STS history by revision
* verify anonymous MTA-STS reachability


### Documentation

* accept MSS-0400 review and park dormant publication race
* close Wave 59 tracker outcomes
* park Wave 60 tasks with evidence
* reconcile local fan-out overrides with root resolution authority
* record MSS-0400 history contract and CI trigger decisions
* sync approved fan-out scheduling and route verification
* sync fan-out protocol and correct MSS-0400 provenance note
* sync polling and integration contracts
* sync wave orchestration and existing-root contracts


### Miscellaneous

* record reviewed identifier history
* refresh identifier baseline

## [0.28.1](https://github.com/trustheader/trustheader/compare/v0.28.0...v0.28.1) (2026-09-15)


### Documentation

* park MTA-STS product writes at release broker boundary

## [0.28.0](https://github.com/trustheader/trustheader/compare/v0.27.2...v0.28.0) (2026-09-14)


### Features

* refresh published MTA-STS testing policies


### Bug Fixes

* accept MTA-STS field whitespace
* complete MTA-STS publication state
* follow MTA-STS discovery delegation
* validate MTA-STS discovery evidence


### Miscellaneous

* refresh identifier history baseline

## [0.27.2](https://github.com/trustheader/trustheader/compare/v0.27.1...v0.27.2) (2026-09-14)


### Documentation

* close Wave 57 delivery tasks


### Miscellaneous

* refresh Wave 57 tracker identifier baseline

## [0.27.1](https://github.com/trustheader/trustheader/compare/v0.27.0...v0.27.1) (2026-09-14)


### Bug Fixes

* expand protected production routes


### Miscellaneous

* refresh route identifier baseline

## [0.27.0](https://github.com/trustheader/trustheader/compare/v0.26.0...v0.27.0) (2026-09-14)


### Features

* complete Wave 57 console and MTA preparation


### Documentation

* sync cost-aware fan-out routing and prompt guidance
* sync fixed Astra low orchestration and rescue routing


### Miscellaneous

* refresh public identifier baseline

## [0.26.0](https://github.com/trustheader/trustheader/compare/v0.25.1...v0.26.0) (2026-09-14)


### Features

* retire inbound receiving compatibility


### Bug Fixes

* **ci:** match inbound setup response
* **ci:** remove completed wave 55 probe surface
* **ci:** retain partial live evidence
* **policy:** avoid identifier method false positive
* **policy:** resolve zones without method syntax


### Documentation

* adopt canonical routing and bounded root rescue
* align recovery contracts and compaction evidence
* **backlog:** reconcile Wave 54 outcomes
* **backlog:** record Wave 55 owner decisions and Wave 54 re-grade
* **backlog:** record wave 55 review corrections
* **backlog:** record wave 55 reviewer corrections
* collapse the 0083 horizon with observed queue state
* park the custom-hostname group and authorise 0353 staging
* record wave 55 live evidence
* record Wave 56 route and design outcomes
* sync root async question policy
* sync same-session fan-out recovery contract


### Build & CI

* add direct email routing reach probe
* add wave 55 live evidence snapshot


### Miscellaneous

* **policy:** record wave 55 evidence history
* **policy:** refresh identifier history baseline
* remove graft code graph wiring
* **reviews:** mute eslint here instead of org-wide
* **reviews:** mute oxc here instead of org-wide

## [0.25.1](https://github.com/trustheader/trustheader/compare/v0.25.0...v0.25.1) (2026-09-10)


### Bug Fixes

* **e2e:** accept classified failure archive keys
* **e2e:** read archive locator from evidence API
* **e2e:** satisfy archive-control lint
* **release:** enforce class migrations and prove archive teardown
* **release:** keep migration guard policy-safe


### Documentation

* reconcile wave53 production evidence and parks
* record Wave 53 re-grade findings and Wave 54 owner decisions


### Miscellaneous

* attest tracker evidence identifier history
* **policy:** attest archive-control lint repair
* **policy:** attest archive-key repair
* **policy:** attest migration guard repair
* **policy:** attest Wave 54 identifier history
* **policy:** refresh identifier history baseline

## [0.25.0](https://github.com/trustheader/trustheader/compare/v0.24.0...v0.25.0) (2026-09-09)


### Features

* **inbound:** bound opaque discard and attribute receiving channels


### Bug Fixes

* **ingest:** preserve canonical UTF-8 extraction budgets


### Documentation

* reconcile Wave 52 released evidence and recovery parks
* record Wave 52 re-grade findings and Wave 53 owner decisions


### Miscellaneous

* **policy:** attest reviewed extraction repair history
* **policy:** reconcile reviewed identifier fingerprints
* refresh reviewed identifier baseline after Wave 52 evidence
* wire graft code graph via MCP

## [0.24.0](https://github.com/trustheader/trustheader/compare/v0.23.0...v0.24.0) (2026-09-08)


### Features

* observe inbound extraction loss and bound selector history


### Bug Fixes

* patch development dependencies for current security advisories
* scan each bounded selector snapshot once


### Documentation

* reconcile completed Wave 52 prerequisites and design
* reconcile wave 51 release and evidence boundaries
* record owner decisions and the applied staging destination split
* track the undisclosed inbound extraction loss as MSS-0381


### Build & CI

* expect action-needed domain health after the destination split


### Miscellaneous

* account for operator capture disposal routes
* record reviewed selector query identifier history
* refresh reviewed dependency identifier history
* refresh reviewed identifier history after closeout
* refresh reviewed identifier history baseline

## [0.23.0](https://github.com/trustheader/trustheader/compare/v0.22.1...v0.23.0) (2026-09-08)


### Features

* **inbound:** add stored capture activation windows


### Bug Fixes

* **assessments:** cover selector snapshot history reads


### Documentation

* reconcile Wave 50 release and evidence boundaries
* sync fan-out protocol, delegated root authority for unattended runs
* sync fan-out protocol, explicit add does not bound the commit


### Miscellaneous

* **policy:** refresh reviewed identifier blobs after capture integration
* refresh reviewed identifier history after Wave 50 reconciliation

## [0.22.1](https://github.com/trustheader/trustheader/compare/v0.22.0...v0.22.1) (2026-09-08)


### Bug Fixes

* strengthen inbound evidence and release controls


### Miscellaneous

* refresh reviewed identifier blob baseline

## [0.22.0] (2026-09-07)


### Features

* add allowlisted proof DNS caller
* add bounded inbound structure capture
* add chat pending-change decision adapter
* add scoped relay and authentication probes
* add secure inbound evidence operations
* advance console v2 surfaces
* advance relay chat SPF and reports surfaces
* advance Wave 43 authenticated surfaces
* automate release-only production deployment
* begin console design system migration
* complete capture-stage telemetry and verified ARC runtime controls
* complete hosted SPF integration
* complete Wave 30 engineering breadth
* complete wave 37 production proof seams
* **deploy:** resolve isolated environments explicitly
* enable durable inbox staging observation
* enable inbound analysis for real operator use
* evaluate inbound alert rules
* freeze sending platform catalogue contract
* harden assessment and retention operations
* harden inbound and production boundaries
* harden report ingestion and diagnostics
* harden retention and assessment surfaces
* harden wave 28 live proof paths
* **ingest:** add bounded durable inbox state machine
* introduce isolation proof and sender evidence
* migrate remaining mapped console surfaces to design system v2
* migrate TLS Explorer to the v2 presentation system
* persist BIMI reporting evidence
* raise the default inbound daily cardinality cap to 10000
* remove temporary isolation proof surface
* reserve chat callback replays before parsing
* schedule correspondent posture checks
* validate trusted inbound MX observations


### Bug Fixes

* accept authenticated isolation route fallback
* accept prior isolation proof state
* accept unquoted SPF TXT records
* accept zone-scoped DNS readback
* attribute and contain report tab overflow
* audit the installed tree so release evidence can be generated
* await production custom domain readiness
* bind console typography to the self-hosted variable fonts
* bootstrap text-only missing worker uploads
* bootstrap text-only missing worker uploads
* bound OTLP metric cardinality
* **ci:** admit reviewed release artifacts
* **ci:** avoid identifier false positive
* **ci:** isolate resolved config scratch files
* **ci:** scope non-admin evidence to production
* **ci:** use canonical resolved config path
* **ci:** use supported remote D1 quick check
* clarify dependency surface failure state
* **client:** preserve migrated controls and measured contrast
* complete immutable release lifecycle
* complete replay handoff and receipt lifecycle safeguards
* **console:** preserve v2 cascade and keyboard focus
* **console:** prove core appearances and correct chart treatment
* **console:** retain contrast across action states
* **console:** use v2 color for inherited table headers
* consolidate Diagnostics receipt totals scans
* deploy probe with Store authorization
* detect non-deliverable mailboxes by label, not by literal domain
* distinguish absent RDAP services
* emit gateway-compatible OTLP telemetry
* evaluate scheduled dependency transitions
* exempt non-deliverable mailboxes from the report-address policy
* export RFC 9991 reports
* extend immutable release recovery to green head
* fence proof DNS and remove unassigned capture migration
* freeze authoritative RDAP TLD overrides
* harden proof authorization and DNS retries
* harden proof DNS and inbound capture boundaries
* harden report authentication and inbox retention
* **inbound:** bound admission and retention with structural diagnostics
* make deployed browser failures attributable
* make isolation teardown retries idempotent
* make wave 28 aggregate populations RFC 9990 clean
* **ops:** validate crafted aggregate reports
* persist registration refresh outcomes
* pin releases to tested commits
* preserve export failures and move daily cron
* preserve export notifications across dismissal transitions
* preserve legacy surface styles during console migration
* preserve lockfile approvals in shallow releases
* preserve native control cascade and resolved color scheme
* preserve overview explanation contract
* preserve relay delivery uncertainty
* preserve the live isolation marker
* probe deterministic public contract
* recover immutable release at tested descendant
* regenerate worker types for inbound enablement
* regenerate worker types with the repository types invocation
* register configured blocklist assessment
* register retained reconciliation schedule and correct theme proofs
* **release:** recover a deploy stranded by an out-of-band binding write
* **release:** release a squash-merged release pull request instead of stranding it
* restore console and deployment policy contracts
* restore dialog focus and table scroll bounds on the Reports route
* restore production OTLP export
* resume interrupted hosted SPF proof updates
* retain resolved aggregate duplicate receipts
* retry the flapping advisory endpoint instead of failing the gate
* satisfy deployment policy for OTLP binding
* scope selector authentication reads by report domain
* **security:** enforce Access before relay routes
* select inbound dialect by message shape and migrate Search
* stabilize deployed report workflows
* stabilize lockfile identifier history
* stabilize operator timestamp months
* surface scheduled registration transitions
* thread the injected runtime through the hosted-SPF absence phase
* tolerate mail records on public hostname
* **ui:** preserve migrated keyboard and narrow-screen contracts
* unblock production release validation
* verify standard ARC signatures and wire isolated relay deployment


### Performance

* **data:** enforce measured D1 query budgets
* **data:** reduce measured D1 query scans


### Refactoring

* prepare staging resource prefix cutover
* retire legacy console foundations and finish remaining style consumers


### Documentation

* add the wave 43 goal and record the browser-suite attribution limit
* add the wave 44 goal
* **agents:** dmarc-reporties to AGENTS.md standard
* **agents:** review fix dmarc-reporties AGENTS.md
* **backlog:** record genuine scheduled export proof
* **backlog:** record scheduled retention evidence
* **backlog:** sync fan-out protocol — CodeRabbit review gate
* **backlog:** sync fan-out protocol — success criteria vs write authority
* close BIMI scoring repair
* close blocklist live proof
* close production environment isolation
* close the apex DMARC task with its read-back evidence
* close the screen map gap and record wave 45 follow-up decisions
* **contributing:** use the real CodeRabbit severity levels
* correct the inbound route findings from live two-route traffic
* correct the inbound route guidance to the underlying distinction
* define provider operation boundaries
* define registration transition proof
* define trusted routing activity boundary
* file live inbound receipt and verdict-parsing defects
* file the CI trigger-deploy defect
* file the mixed light and dark theme rendering bug
* file the permanent per-minute processor cron defect
* file the scheduled-export delivery recording defect
* finalize identifier history fix
* freeze dual sender identity evidence
* freeze inbound sender evidence seam
* park the CI security sensors and record why they are inapplicable
* park wave 28 scheduled validation
* publish Wave 40 report
* re-import the fan-out protocol at c1e6cb0
* reconcile inbound quality evidence
* reconcile production release evidence
* reconcile Wave 30 live evidence
* reconcile Wave 33 live controls
* reconcile wave 38 evidence
* reconcile Wave 44 released evidence and remaining boundaries
* reconcile Wave 45 evidence and resume boundaries [skip ci]
* record failed isolation release preflight
* record the ARC survival mechanism on the inbound re-sent route
* record the bounded inbound capture evidence gap
* record the completed relay preconditions on MSS-0188
* record the documentation Access read-back evidence for MSS-0264
* record the first genuine smtp-origin aggregates parsing in production
* record the frozen seam blocking the pre-resolution replay
* record the pre-Worker inbound rejection finding
* record the production operator identity and the recovered reports
* record wave 28 DNS proof recovery
* record wave 28 owner decisions
* record wave 28 proof blockers
* record wave 29 owner decisions and the rig authenticity fix
* record Wave 33 evidence and blockers
* record wave 35 lane evidence
* record Wave 36 evidence
* record Wave 43 task evidence
* record wave 44 follow-up decisions and three findings as tasks
* record wave 44 owner decisions, relay sending identity and the bootstrap task
* repair repository-only links in the published site
* retire the lease objective from the sealed-verdict task
* rewrite the wave 44 goal after overturning the mail diagnosis
* sync agent-docs, a wave's launch message is a file not a chat block
* sync Astra routing and default wave reports to files
* sync authorised Astra root judgement
* sync bao-login-is-approval and by-path push-key import
* sync fan-out protocol from agent-docs ad7abd2
* sync nineteen-worker Codex fan-out guidance
* sync wave-root stage authority and lab-Mac GUI gate
* track inbound evidence retention and admission fairness
* **tracker:** close console matrix and retain live boundaries
* **tracker:** park the owner-authority blockers and date the retention boundary


### Build & CI

* adopt the just task surface
* align release evidence with pinned toolchain
* pin generated types toolchain
* recalibrate diagnostics rows-read budget
* reconcile cron triggers without zone-route scope


### Miscellaneous

* account for operator refresh API and reviewed identifiers
* align CodeRabbit review configuration
* **backlog:** add MSS-0349 — migrate the repo task surface to just
* **backlog:** name the whole gate in definition_of_done
* **backlog:** ratify ci as the sanctioned superset of check
* **backlog:** reconcile Wave 34 browser evidence
* **backlog:** record wave 31 evidence
* **backlog:** track Wave 32 UI defects
* **backlog:** wire the fleet migration ordering into this task
* baseline fictional console identifiers
* baseline identifier scanner history
* baseline immutable release identifiers
* baseline isolation teardown identifiers
* baseline public readiness identifiers
* baseline scanner identity update
* close Wave 30 proof window
* complete the just task surface migration
* **deploy:** freeze explicit environment identifier seam
* exclude console design export from Biome
* **main:** release 0.10.0
* **main:** release 0.10.0
* **main:** release 0.10.1
* **main:** release 0.10.1
* **main:** release 0.10.2
* **main:** release 0.10.2
* **main:** release 0.10.3
* **main:** release 0.10.3
* **main:** release 0.10.4
* **main:** release 0.10.4
* **main:** release 0.11.0
* **main:** release 0.11.0
* **main:** release 0.11.1
* **main:** release 0.11.1
* **main:** release 0.11.2
* **main:** release 0.11.2
* **main:** release 0.11.3
* **main:** release 0.11.3
* **main:** release 0.11.4
* **main:** release 0.11.4
* **main:** release 0.11.5
* **main:** release 0.11.5
* **main:** release 0.12.0
* **main:** release 0.12.0
* **main:** release 0.13.0
* **main:** release 0.13.0
* **main:** release 0.13.1
* **main:** release 0.13.1
* **main:** release 0.13.2
* **main:** release 0.13.2
* **main:** release 0.13.3
* **main:** release 0.13.3
* **main:** release 0.14.0
* **main:** release 0.14.0
* **main:** release 0.15.0
* **main:** release 0.15.0
* **main:** release 0.16.0
* **main:** release 0.16.0
* **main:** release 0.17.0
* **main:** release 0.17.0
* **main:** release 0.18.0
* **main:** release 0.18.0
* **main:** release 0.18.1
* **main:** release 0.18.1
* **main:** release 0.19.0
* **main:** release 0.19.0
* **main:** release 0.20.0
* **main:** release 0.20.0
* **main:** release 0.20.1
* **main:** release 0.20.1
* **main:** release 0.21.0
* **main:** release 0.3.0
* **main:** release 0.4.0
* **main:** release 0.4.0
* **main:** release 0.4.1
* **main:** release 0.4.1
* **main:** release 0.5.0
* **main:** release 0.5.0
* **main:** release 0.5.1
* **main:** release 0.5.1
* **main:** release 0.6.0
* **main:** release 0.6.0
* **main:** release 0.7.0
* **main:** release 0.7.0
* **main:** release 0.8.0
* **main:** release 0.8.0
* **main:** release 0.9.0
* **main:** release 0.9.0
* move the daily schedule to 10:00Z for wave 29 live validation
* **policy:** rebaseline reviewed identifiers after the parks and 0.21.0
* **policy:** rebaseline reviewed identifiers after the release gate fix
* **policy:** record existing screen map fingerprint
* **policy:** refresh baseline after alarm fixture correction
* **policy:** refresh baseline after browser contract repairs
* **policy:** refresh baseline after final route repairs
* **policy:** refresh baseline after validated follow-ups
* **policy:** refresh existing identifier fingerprints after wave 48
* **policy:** refresh identifier baseline after console repair
* **policy:** refresh identifier history baseline
* **policy:** refresh release identifier baseline
* **policy:** refresh the identifier baseline after the park
* **policy:** rekey existing console evidence fingerprints
* **policy:** retain reviewed inbox boundary
* reconcile Just task surface
* reconcile wave 27 evidence ledger
* reconcile Wave 33 task evidence
* record the located mail fault and refresh the identifier baseline
* record the main-thread corrections to three wave 41 premises
* record Wave 41 task dispositions
* record Wave 42 evidence and boundaries
* refresh blocklist identifier history
* refresh configuration history baseline
* refresh dependency identifier baseline
* refresh dependency transition identifier baseline
* refresh DNS verifier identifier history
* refresh identifier baseline
* refresh identifier baseline
* refresh identifier baseline
* refresh identifier baseline
* refresh identifier baseline
* refresh identifier baseline
* refresh identifier baseline
* refresh identifier baseline after console retirement
* refresh identifier baseline after control correction
* refresh identifier baseline after the release fix
* refresh identifier baseline after the route corrections
* refresh identifier baseline after Wave 47 source
* refresh identifier baseline for capture evidence notes
* refresh identifier history
* refresh identifier history after Wave 44 source commit
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history for selector query repair
* refresh identifier history for SPF proof recovery
* refresh known identifier fingerprints after toast fix
* refresh public identifier baseline
* refresh public identifier baseline
* refresh public identifier baseline
* refresh public identifier fingerprints
* refresh public identifier fingerprints
* refresh public probe identifier history
* refresh readiness identifier history
* refresh registration transition identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release repair identifier history
* refresh reviewed identifier fingerprints after wave49 source
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier history baseline
* refresh Wave 41 identifier history baseline
* regenerate identifier baseline after console migration
* regenerate identifier baseline after Diagnostics fix
* regenerate identifier baseline after TLS and schedule changes
* retire wave 38 proof scaffolding
* roll back durable inbox enablement
* track E2E type debt

## [0.21.0] (2026-09-07)


### Features

* complete capture-stage telemetry and verified ARC runtime controls


### Bug Fixes

* **console:** retain contrast across action states
* preserve export notifications across dismissal transitions


### Documentation

* **tracker:** close console matrix and retain live boundaries


### Miscellaneous

* **policy:** record existing screen map fingerprint
* refresh known identifier fingerprints after toast fix
* refresh reviewed identifier fingerprints after wave49 source

## [0.20.1](https://github.com/trustheader/trustheader/compare/v0.20.0...v0.20.1) (2026-09-07)


### Bug Fixes

* **release:** recover a deploy stranded by an out-of-band binding write


### Documentation

* retire the lease objective from the sealed-verdict task


### Miscellaneous

* refresh identifier baseline after the release fix

## [0.20.0](https://github.com/trustheader/trustheader/compare/v0.19.0...v0.20.0) (2026-09-07)


### Features

* raise the default inbound daily cardinality cap to 10000


### Bug Fixes

* bind console typography to the self-hosted variable fonts
* **console:** prove core appearances and correct chart treatment
* **inbound:** bound admission and retention with structural diagnostics
* preserve native control cascade and resolved color scheme
* select inbound dialect by message shape and migrate Search


### Refactoring

* retire legacy console foundations and finish remaining style consumers


### Documentation

* close the apex DMARC task with its read-back evidence
* close the screen map gap and record wave 45 follow-up decisions
* correct the inbound route findings from live two-route traffic
* park the CI security sensors and record why they are inapplicable
* record the bounded inbound capture evidence gap
* track inbound evidence retention and admission fairness


### Miscellaneous

* **policy:** refresh existing identifier fingerprints after wave 48
* **policy:** refresh the identifier baseline after the park
* **policy:** rekey existing console evidence fingerprints
* refresh identifier baseline after console retirement
* refresh identifier baseline after control correction
* refresh identifier baseline after the route corrections
* refresh identifier baseline after Wave 47 source
* refresh identifier baseline for capture evidence notes

## [0.19.0](https://github.com/trustheader/trustheader/compare/v0.18.1...v0.19.0) (2026-09-06)


### Features

* migrate remaining mapped console surfaces to design system v2
* migrate TLS Explorer to the v2 presentation system


### Bug Fixes

* **client:** preserve migrated controls and measured contrast
* complete replay handoff and receipt lifecycle safeguards
* **console:** preserve v2 cascade and keyboard focus
* **console:** use v2 color for inherited table headers
* consolidate Diagnostics receipt totals scans
* register retained reconciliation schedule and correct theme proofs
* **ui:** preserve migrated keyboard and narrow-screen contracts


### Documentation

* **agents:** dmarc-reporties to AGENTS.md standard
* **agents:** review fix dmarc-reporties AGENTS.md
* file the mixed light and dark theme rendering bug
* record the completed relay preconditions on MSS-0188
* record the documentation Access read-back evidence for MSS-0264
* record wave 44 follow-up decisions and three findings as tasks
* sync fan-out protocol from agent-docs ad7abd2


### Miscellaneous

* account for operator refresh API and reviewed identifiers
* **policy:** refresh baseline after alarm fixture correction
* **policy:** refresh baseline after browser contract repairs
* **policy:** refresh baseline after final route repairs
* **policy:** refresh baseline after validated follow-ups
* **policy:** refresh identifier baseline after console repair
* regenerate identifier baseline after console migration
* regenerate identifier baseline after Diagnostics fix
* regenerate identifier baseline after TLS and schedule changes

## [0.18.1](https://github.com/trustheader/trustheader/compare/v0.18.0...v0.18.1) (2026-09-05)


### Documentation

* reconcile Wave 44 released evidence and remaining boundaries

## [0.18.0](https://github.com/trustheader/trustheader/compare/v0.17.0...v0.18.0) (2026-09-05)


### Features

* advance relay chat SPF and reports surfaces
* advance Wave 43 authenticated surfaces


### Bug Fixes

* attribute and contain report tab overflow
* audit the installed tree so release evidence can be generated
* make deployed browser failures attributable
* restore dialog focus and table scroll bounds on the Reports route
* retry the flapping advisory endpoint instead of failing the gate
* scope selector authentication reads by report domain
* stabilize deployed report workflows
* thread the injected runtime through the hosted-SPF absence phase
* verify standard ARC signatures and wire isolated relay deployment


### Documentation

* add the wave 43 goal and record the browser-suite attribution limit
* add the wave 44 goal
* record the first genuine smtp-origin aggregates parsing in production
* record the frozen seam blocking the pre-resolution replay
* record the production operator identity and the recovered reports
* record Wave 43 task evidence
* record wave 44 owner decisions, relay sending identity and the bootstrap task
* rewrite the wave 44 goal after overturning the mail diagnosis
* sync agent-docs, a wave's launch message is a file not a chat block
* sync Astra routing and default wave reports to files
* sync bao-login-is-approval and by-path push-key import
* sync nineteen-worker Codex fan-out guidance
* sync wave-root stage authority and lab-Mac GUI gate


### Miscellaneous

* align CodeRabbit review configuration
* record the located mail fault and refresh the identifier baseline
* record Wave 42 evidence and boundaries
* refresh identifier history after Wave 44 source commit
* refresh identifier history for selector query repair
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier baseline
* refresh the public identifier history baseline

## [0.17.0](https://github.com/trustheader/trustheader/compare/v0.16.0...v0.17.0) (2026-09-04)


### Features

* add secure inbound evidence operations


### Bug Fixes

* deploy probe with Store authorization
* detect non-deliverable mailboxes by label, not by literal domain
* exempt non-deliverable mailboxes from the report-address policy


### Documentation

* re-import the fan-out protocol at c1e6cb0


### Miscellaneous

* record Wave 41 task dispositions
* refresh configuration history baseline
* refresh identifier history baseline
* refresh the public identifier baseline
* refresh Wave 41 identifier history baseline

## [0.16.0](https://github.com/trustheader/trustheader/compare/v0.15.0...v0.16.0) (2026-09-03)


### Features

* advance console v2 surfaces
* begin console design system migration
* reserve chat callback replays before parsing
* validate trusted inbound MX observations


### Bug Fixes

* preserve legacy surface styles during console migration
* preserve overview explanation contract
* restore console and deployment policy contracts
* restore production OTLP export
* retain resolved aggregate duplicate receipts
* satisfy deployment policy for OTLP binding


### Documentation

* close production environment isolation
* publish Wave 40 report


### Miscellaneous

* refresh public identifier baseline
* refresh public identifier baseline

## [0.15.0](https://github.com/trustheader/trustheader/compare/v0.14.0...v0.15.0) (2026-09-02)


### Features

* enable durable inbox staging observation


### Refactoring

* prepare staging resource prefix cutover


### Documentation

* **backlog:** record scheduled retention evidence
* reconcile wave 38 evidence


### Build & CI

* recalibrate diagnostics rows-read budget


### Miscellaneous

* refresh identifier baseline
* refresh identifier baseline
* refresh identifier baseline
* retire wave 38 proof scaffolding
* roll back durable inbox enablement

## [0.14.0](https://github.com/trustheader/trustheader/compare/v0.13.3...v0.14.0) (2026-08-31)


### Features

* remove temporary isolation proof surface


### Miscellaneous

* baseline isolation teardown identifiers

## [0.13.3](https://github.com/trustheader/trustheader/compare/v0.13.2...v0.13.3) (2026-08-31)


### Bug Fixes

* accept prior isolation proof state


### Documentation

* record failed isolation release preflight

## [0.13.2](https://github.com/trustheader/trustheader/compare/v0.13.1...v0.13.2) (2026-08-31)


### Bug Fixes

* tolerate mail records on public hostname


### Miscellaneous

* baseline public readiness identifiers

## [0.13.1](https://github.com/trustheader/trustheader/compare/v0.13.0...v0.13.1) (2026-08-31)


### Bug Fixes

* accept authenticated isolation route fallback
* complete immutable release lifecycle


### Miscellaneous

* baseline immutable release identifiers

## [0.13.0] (2026-08-31)


### Features

* add allowlisted proof DNS caller
* add bounded inbound structure capture
* add chat pending-change decision adapter
* add credential-free hosted SPF core
* add Lightkeep design foundation
* add scoped relay and authentication probes
* add SPF lookup budget remediation
* add wave 9 storage contracts
* **api:** add safe notification and metadata routes
* automate release-only production deployment
* bound inbound copy admission
* bound resolved archive retention
* complete hosted SPF integration
* complete wave 12 email security surfaces
* complete wave 19 integration
* complete wave 20 ingest hardening
* complete Wave 30 engineering breadth
* complete wave 37 production proof seams
* deliver wave 10 platform surfaces
* deliver wave 11 rollout and ingest foundations
* deliver wave 18 usability and evidence foundations
* **deploy:** resolve isolated environments explicitly
* enable inbound analysis for real operator use
* evaluate inbound alert rules
* freeze inbound read model and schema seams
* freeze sending platform catalogue contract
* harden assessment and retention operations
* harden hosted BIMI assets
* harden inbound and production boundaries
* harden report ingestion and diagnostics
* harden retention and assessment surfaces
* harden wave 28 live proof paths
* **ingest:** add bounded durable inbox state machine
* integrate hosted BIMI and chat boundaries
* integrate hosted BIMI and pending changes
* integrate wave 13 security and export surfaces
* introduce isolation proof and sender evidence
* make ingest liveness observable
* persist BIMI reporting evidence
* reserve wave 27 capability seams
* restore usable core product workflows
* schedule correspondent posture checks
* scope alert email to an allowlisted verified recipient
* ship Lightkeep reporting surfaces
* **wave24:** deliver operations and inbound capabilities (MSS-0247)
* wire alert evaluation and email delivery
* wire durable alert coordination


### Bug Fixes

* accept bodyless POST and DELETE on the alert channel endpoints
* accept unquoted SPF TXT records
* accept zone-scoped DNS readback
* allow stakeholder HTML downloads
* announce each scheduled export download field separately
* **api:** align documented request bodies
* apply durable object migrations before version upload
* assert the download filename segment correctly
* await production custom domain readiness
* bootstrap text-only missing worker uploads
* bootstrap text-only missing worker uploads
* bound OTLP metric cardinality
* bound retained reconciliation batches
* **ci:** admit reviewed release artifacts
* **ci:** avoid identifier false positive
* **ci:** isolate resolved config scratch files
* **ci:** scope non-admin evidence to production
* **ci:** use canonical resolved config path
* **ci:** use supported remote D1 quick check
* clarify dependency surface failure state
* close wave 19 evidence gaps
* detect DMARC failure report MIME parts
* distinguish absent RDAP services
* distinguish direct OTLP exports
* emit gateway-compatible OTLP telemetry
* evaluate scheduled dependency transitions
* export RFC 9991 reports
* fail closed for unauthenticated report analytics
* fence proof DNS and remove unassigned capture migration
* file nine defects found by using the deployed application
* filter authenticity baseline before limit
* freeze authoritative RDAP TLD overrides
* harden bounded processing paths
* harden proof authorization and DNS retries
* harden proof DNS and inbound capture boundaries
* harden report authentication and inbox retention
* harden wave 11 replay and rollout paths
* harden wave 18 policy and scheduling checks
* **ingest:** classify mailed TLS reports after MIME decode
* **ingest:** signal only terminal DLQ attempt
* keep echarts in one chunk so charts mount in production
* keep wave prerequisites fail closed
* link new-sender alerts to source onboarding
* make restore verification resumable
* make triage browser proof baseline-relative
* make wave 28 aggregate populations RFC 9990 clean
* **MSS-0294:** restore wave 24 deployed-person gate
* **MSS-0294:** scope legacy mobile header rules
* **ops:** validate crafted aggregate reports
* persist registration refresh outcomes
* pin releases to tested commits
* preserve export failures and move daily cron
* preserve lockfile approvals in shallow releases
* preserve pre-versioned MTA-STS policy
* preserve relay delivery uncertainty
* preserve the live isolation marker
* probe deterministic public contract
* reconcile retained payload identities
* reconcile retained TLS JSON payloads
* regenerate worker types for inbound enablement
* regenerate worker types with the repository types invocation
* register configured blocklist assessment
* register report authorization RPC worker
* rename terminal DLQ alert UID
* repair screened failure classifications
* resolve production D1 bindings
* retain pre-RFC 9991 failure reports
* scope report triage to policy domain
* screen retained failure report siblings
* **security:** enforce Access before relay routes
* stabilize lockfile identifier history
* stop the domain name colliding with row status text
* stream scheduled exports into R2 safely
* surface scheduled registration transitions
* tenant-scope migration guards
* track vendored parser runtime
* unblock production release validation


### Performance

* **data:** enforce measured D1 query budgets
* **data:** reduce measured D1 query scans


### Refactoring

* **client:** split product surfaces into one file per page
* rename the product from Lightkeep to TrustHeader


### Documentation

* assign the synthetic reporter roles to the acquired domains
* audit dependency and dataset licensing
* authorise the three ingest structural decisions wave 19 parked on
* **backlog:** close email delivery evidence
* **backlog:** close terminal DLQ live alert
* **backlog:** close wave 22 lanes
* **backlog:** dispatch wave 23 implementation lanes
* **backlog:** file self-host operations, evaluation, hosted BIMI, discovery, search, telemetry and audit follow-ups
* **backlog:** file the adjacent-capability sweep decisions
* **backlog:** file the deployed-instance visual audit into the Operations milestone
* **backlog:** finalize MSS-0268 and MSS-0283, record morning unblocks
* **backlog:** open the Operations milestone from the product gap analysis
* **backlog:** point MSS-0244 at the existing dispatch implementations
* **backlog:** record documentation dispatch gate
* **backlog:** record genuine scheduled export proof
* **backlog:** record wave 24 owner decisions and frozen seams
* **backlog:** record wave 26 owner decisions and authorisations
* **backlog:** retarget the sources rework at the category-norm model and file follow-ups
* **backlog:** scope the opt-in inbound mail analysis capability as milestone m-12
* **backlog:** start wave 23 implementation lanes
* **backlog:** sync fan-out protocol — CodeRabbit review gate
* **backlog:** sync fan-out protocol — success criteria vs write authority
* close BIMI scoring repair
* close blocklist live proof
* close the documentation site task
* close the runner policy task and unpark the rate-limit scope
* close the seven alert and source-decision contract gaps wave 7 found
* close the wave 17 lanes that browser evidence now proves
* close wave 20 diagnostics lanes
* **contributing:** use the real CodeRabbit severity levels
* correct the inbound route guidance to the underlying distinction
* correct wave 16 lane totals
* define provider operation boundaries
* define registration transition proof
* define trusted routing activity boundary
* describe six Worker topology
* file live inbound receipt and verdict-parsing defects
* file post-wave-20 findings on the unarmable no-report alarm
* file the CI trigger-deploy defect
* file the defects the documentation pass found
* file the permanent per-minute processor cron defect
* file the scheduled-export delivery recording defect
* file two live alerting findings from post-wave verification
* finalize identifier history fix
* finalize scoped triage proof
* finalize wave 17 lane boundaries
* finalize wave 18 task evidence
* format synthetic reporter plan
* freeze dual sender identity evidence
* freeze failure report storage, privacy and dispatch
* freeze hosted SPF authority contract
* freeze inbound sender evidence seam
* freeze raw archive retrieval, report evidence and selector health
* freeze the seams wave 8 parked on
* freeze wave 9 ingest seams
* land the completed TrustHeader design
* land the Lightkeep design handoff and its implementation backlog
* park legacy report evidence
* park wave 26 blocked lanes
* park wave 28 scheduled validation
* plan the synthetic reporter harness and its test domains
* publish a monitored security contact
* publish operator workflows
* reconcile inbound quality evidence
* reconcile operator guidance and decision boundaries
* reconcile production release evidence
* reconcile wave 26 task evidence
* reconcile Wave 30 live evidence
* reconcile Wave 33 live controls
* record owner decisions unblocking alerting, isolation, ingest and rate limiting
* record restore proof
* record the ARC survival mechanism on the inbound re-sent route
* record the authorised disable of the echo alert channels
* record the owner's domain row layout decision
* record the pre-Worker inbound rejection finding
* record the wave 8 product, charting and responsive decisions
* record two failure-report defects found by a controlled generator
* record wave 15 production evidence
* record wave 27 owner decisions on the affected tasks
* record wave 27 product decisions
* record wave 28 DNS proof recovery
* record wave 28 owner decisions
* record wave 28 proof blockers
* record wave 29 owner decisions and the rig authenticity fix
* record Wave 33 evidence and blockers
* record wave 35 lane evidence
* record Wave 36 evidence
* record wave 7 alert boundaries
* record wave 9 lane state
* record what must be redone on every design re-export
* render the implementation-status badges as spans
* report wave 16
* require deployed workflows to discriminate, and fix the ordering that blocked them
* set the wave 9 goal
* two registrations cover the five synthetic reporter roles


### Build & CI

* add multi-location rate-limit evidence
* adopt the just task surface
* align release evidence with pinned toolchain
* dispatch documentation rebuilds
* exclude the release-please manifest from biome formatting
* **MSS-0283:** drop the gh CLI dependency from the release inventory step
* pin every workflow job to the self-hosted runner pool
* pin generated types toolchain
* reconcile cron triggers without zone-route scope
* skip restored stateful browser evidence
* wait for the deployed origin to serve this build before browser tests


### Security

* withdraw app DNS credential reach


### Miscellaneous

* assign wave 27 phase-one lanes
* **backlog:** add MSS-0349 — migrate the repo task surface to just
* **backlog:** name the whole gate in definition_of_done
* **backlog:** ratify ci as the sanctioned superset of check
* **backlog:** reconcile Wave 34 browser evidence
* **backlog:** record wave 31 evidence
* **backlog:** track Wave 32 UI defects
* **backlog:** wire the fleet migration ordering into this task
* baseline fictional console identifiers
* baseline identifier scanner history
* baseline scanner identity update
* checkpoint Wave 9 alerting and parser boundaries
* close completed wave 21 lanes
* close MSS-0169
* close wave 21 liveness alarms
* close wave 23 tasks
* close Wave 30 proof window
* complete the just task surface migration
* **deploy:** freeze explicit environment identifier seam
* exclude console design export from Biome
* file two wave 14 defects and unblock wave 15 lanes
* file wave 16 hardening tasks and unblock two dependents
* finalize proven wave 25 tasks
* finalize readiness gate repair
* finalize wave 10 tracker
* finalize wave 12 evidence
* finalize wave 25 evidence ledger
* freeze wave 11 lane contracts
* **main:** release 0.1.0
* **main:** release 0.1.1
* **main:** release 0.1.1
* **main:** release 0.10.0
* **main:** release 0.10.0
* **main:** release 0.10.1
* **main:** release 0.10.1
* **main:** release 0.10.2
* **main:** release 0.10.2
* **main:** release 0.10.3
* **main:** release 0.10.3
* **main:** release 0.10.4
* **main:** release 0.10.4
* **main:** release 0.11.0
* **main:** release 0.11.0
* **main:** release 0.11.1
* **main:** release 0.11.1
* **main:** release 0.11.2
* **main:** release 0.11.2
* **main:** release 0.11.3
* **main:** release 0.11.3
* **main:** release 0.11.4
* **main:** release 0.11.4
* **main:** release 0.11.5
* **main:** release 0.11.5
* **main:** release 0.12.0
* **main:** release 0.12.0
* **main:** release 0.2.0
* **main:** release 0.3.0
* **main:** release 0.4.0
* **main:** release 0.4.0
* **main:** release 0.4.1
* **main:** release 0.4.1
* **main:** release 0.5.0
* **main:** release 0.5.0
* **main:** release 0.5.1
* **main:** release 0.5.1
* **main:** release 0.6.0
* **main:** release 0.6.0
* **main:** release 0.7.0
* **main:** release 0.7.0
* **main:** release 0.8.0
* **main:** release 0.8.0
* **main:** release 0.9.0
* **main:** release 0.9.0
* migrate linting and formatting to Biome
* move the daily schedule to 10:00Z for wave 29 live validation
* **MSS-0289:** bind hosted asset storage
* **MSS-0316:** bind pending change workflow
* park wave 16 dependent chains
* **policy:** refresh identifier history baseline
* **policy:** refresh release identifier baseline
* **policy:** retain reviewed inbox boundary
* process wave 10 and unpark on disproved blockers
* publish MTA-STS policy discovery and unblock AC6
* reconcile Just task surface
* reconcile wave 26 evidence lanes
* reconcile wave 27 evidence ledger
* reconcile Wave 33 task evidence
* record authenticated API review findings
* record MTA-STS deployment repair
* record new-sender evidence boundary
* record wave 11 decisions and unpark on them
* record wave 22 decisions and queue wave 23
* record webhook and email proof outcomes
* refresh blocklist identifier history
* refresh dependency identifier baseline
* refresh dependency transition identifier baseline
* refresh DNS verifier identifier history
* refresh identifier baseline
* refresh identifier history
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh public identifier baseline
* refresh public identifier fingerprints
* refresh public identifier fingerprints
* refresh public probe identifier history
* refresh readiness identifier history
* refresh registration transition identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier baseline
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release identifier history
* refresh release repair identifier history
* refresh Worker binding types
* scaffold chat callback bindings
* track E2E type debt
* track the design re-skin as its own task
* unblock wave 14 lanes on executed owner decisions
* unblock wave 21 parks and file the wiring gaps
* unpark on the chart repair and disproved telemetry finding
* unpark seven tasks on executed owner decisions
* untrack the wave 16 report
* **wave24:** finalize proven tracker items

## [0.12.0] (2026-08-31)


### Features

* introduce isolation proof and sender evidence


### Documentation

* close blocklist live proof
* freeze dual sender identity evidence
* reconcile production release evidence


### Miscellaneous

* refresh identifier history

## [0.11.5](https://github.com/trustheader/trustheader/compare/v0.11.4...v0.11.5) (2026-08-31)


### Bug Fixes

* pin releases to tested commits


### Miscellaneous

* refresh release identifier history

## [0.11.4](https://github.com/trustheader/trustheader/compare/v0.11.3...v0.11.4) (2026-08-31)


### Bug Fixes

* register configured blocklist assessment


### Miscellaneous

* refresh blocklist identifier history

## [0.11.3](https://github.com/trustheader/trustheader/compare/v0.11.2...v0.11.3) (2026-08-30)


### Bug Fixes

* probe deterministic public contract


### Miscellaneous

* refresh public probe identifier history

## [0.11.2](https://github.com/trustheader/trustheader/compare/v0.11.1...v0.11.2) (2026-08-30)


### Bug Fixes

* accept zone-scoped DNS readback


### Miscellaneous

* refresh DNS verifier identifier history

## [0.11.1](https://github.com/trustheader/trustheader/compare/v0.11.0...v0.11.1) (2026-08-30)


### Bug Fixes

* unblock production release validation


### Miscellaneous

* refresh release repair identifier history

## [0.11.0](https://github.com/trustheader/trustheader/compare/v0.10.4...v0.11.0) (2026-08-30)


### Features

* complete wave 37 production proof seams


### Bug Fixes

* await production custom domain readiness


### Miscellaneous

* refresh identifier history baseline
* refresh readiness identifier history

## [0.10.4](https://github.com/trustheader/trustheader/compare/v0.10.3...v0.10.4) (2026-08-30)


### Documentation

* freeze inbound sender evidence seam

## [0.10.3](https://github.com/trustheader/trustheader/compare/v0.10.2...v0.10.3) (2026-08-30)


### Documentation

* record Wave 36 evidence

## [0.10.2](https://github.com/trustheader/trustheader/compare/v0.10.1...v0.10.2) (2026-08-30)


### Bug Fixes

* bootstrap text-only missing worker uploads

## [0.10.1](https://github.com/trustheader/trustheader/compare/v0.10.0...v0.10.1) (2026-08-30)


### Bug Fixes

* **ci:** use supported remote D1 quick check

## [0.10.0](https://github.com/trustheader/trustheader/compare/v0.9.0...v0.10.0) (2026-08-30)


### Features

* automate release-only production deployment

## [0.9.0](https://github.com/trustheader/trustheader/compare/v0.8.0...v0.9.0) (2026-08-30)


### Features

* harden inbound and production boundaries


### Documentation

* record wave 35 lane evidence


### Miscellaneous

* refresh identifier history baseline

## [0.8.0](https://github.com/trustheader/trustheader/compare/v0.7.0...v0.8.0) (2026-08-29)


### Features

* harden report ingestion and diagnostics


### Bug Fixes

* harden report authentication and inbox retention


### Miscellaneous

* **backlog:** name the whole gate in definition_of_done
* **backlog:** ratify ci as the sanctioned superset of check
* **backlog:** reconcile Wave 34 browser evidence
* **backlog:** wire the fleet migration ordering into this task
* reconcile Just task surface
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline
* refresh identifier history baseline

## [0.7.0](https://github.com/trustheader/trustheader/compare/v0.6.0...v0.7.0) (2026-08-28)


### Features

* harden assessment and retention operations


### Bug Fixes

* accept unquoted SPF TXT records


### Documentation

* **backlog:** sync fan-out protocol — success criteria vs write authority
* reconcile Wave 33 live controls
* record Wave 33 evidence and blockers


### Build & CI

* adopt the just task surface


### Miscellaneous

* complete the just task surface migration
* reconcile Wave 33 task evidence
* refresh identifier baseline
* refresh public identifier fingerprints
* refresh public identifier fingerprints

## [0.6.0](https://github.com/trustheader/trustheader/compare/v0.5.1...v0.6.0) (2026-08-28)


### Features

* **deploy:** resolve isolated environments explicitly
* **ingest:** add bounded durable inbox state machine


### Bug Fixes

* **ci:** admit reviewed release artifacts
* **ci:** avoid identifier false positive
* **ci:** isolate resolved config scratch files
* **ci:** use canonical resolved config path
* **ops:** validate crafted aggregate reports
* **security:** enforce Access before relay routes


### Performance

* **data:** enforce measured D1 query budgets
* **data:** reduce measured D1 query scans


### Documentation

* **backlog:** sync fan-out protocol — CodeRabbit review gate
* **contributing:** use the real CodeRabbit severity levels


### Miscellaneous

* **backlog:** add MSS-0349 — migrate the repo task surface to just
* **backlog:** track Wave 32 UI defects
* **deploy:** freeze explicit environment identifier seam
* **policy:** retain reviewed inbox boundary

## [0.5.1](https://github.com/trustheader/trustheader/compare/v0.5.0...v0.5.1) (2026-08-28)


### Bug Fixes

* **ci:** scope non-admin evidence to production
* distinguish absent RDAP services
* freeze authoritative RDAP TLD overrides


### Miscellaneous

* **backlog:** record wave 31 evidence
* **policy:** refresh identifier history baseline

## [0.5.0](https://github.com/trustheader/trustheader/compare/v0.4.1...v0.5.0) (2026-08-28)


### Features

* complete Wave 30 engineering breadth
* freeze sending platform catalogue contract


### Bug Fixes

* clarify dependency surface failure state
* evaluate scheduled dependency transitions
* persist registration refresh outcomes
* surface scheduled registration transitions


### Documentation

* **backlog:** record genuine scheduled export proof
* define provider operation boundaries
* define registration transition proof
* define trusted routing activity boundary
* reconcile Wave 30 live evidence


### Build & CI

* align release evidence with pinned toolchain
* pin generated types toolchain


### Miscellaneous

* close Wave 30 proof window
* refresh dependency identifier baseline
* refresh dependency transition identifier baseline
* refresh public identifier baseline
* refresh registration transition identifier baseline
* refresh release identifier baseline

## [0.4.1](https://github.com/trustheader/trustheader/compare/v0.4.0...v0.4.1) (2026-08-27)


### Documentation

* correct the inbound route guidance to the underlying distinction
* file the CI trigger-deploy defect
* file the permanent per-minute processor cron defect
* file the scheduled-export delivery recording defect
* record the ARC survival mechanism on the inbound re-sent route
* record the pre-Worker inbound rejection finding
* record wave 29 owner decisions and the rig authenticity fix


### Build & CI

* reconcile cron triggers without zone-route scope


### Miscellaneous

* move the daily schedule to 10:00Z for wave 29 live validation

## [0.4.0](https://github.com/trustheader/trustheader/compare/v0.3.0...v0.4.0) (2026-08-27)


### Features

* add allowlisted proof DNS caller
* add bounded inbound structure capture
* add chat pending-change decision adapter
* enable inbound analysis for real operator use
* harden wave 28 live proof paths


### Bug Fixes

* export RFC 9991 reports
* fence proof DNS and remove unassigned capture migration
* harden proof authorization and DNS retries
* harden proof DNS and inbound capture boundaries
* make wave 28 aggregate populations RFC 9990 clean
* preserve export failures and move daily cron
* preserve relay delivery uncertainty
* regenerate worker types for inbound enablement
* regenerate worker types with the repository types invocation


### Documentation

* file live inbound receipt and verdict-parsing defects
* park wave 28 scheduled validation
* record wave 28 DNS proof recovery
* record wave 28 owner decisions
* record wave 28 proof blockers

## [0.3.0](https://github.com/trustheader/trustheader/compare/v0.2.0...v0.3.0) (2026-08-26)


### Features

* add scoped relay and authentication probes
* complete hosted SPF integration
* evaluate inbound alert rules
* freeze inbound read model and schema seams
* persist BIMI reporting evidence
* reserve wave 27 capability seams
* schedule correspondent posture checks


### Bug Fixes

* bound OTLP metric cardinality
* emit gateway-compatible OTLP telemetry


### Documentation

* record wave 27 product decisions


### Miscellaneous

* assign wave 27 phase-one lanes
* reconcile wave 27 evidence ledger
* track E2E type debt

## [0.2.0](https://github.com/trustheader/trustheader/compare/v0.1.1...v0.2.0) (2026-08-25)


### Features

* add credential-free hosted SPF core
* bound inbound copy admission
* harden hosted BIMI assets
* integrate hosted BIMI and chat boundaries
* integrate hosted BIMI and pending changes


### Bug Fixes

* apply durable object migrations before version upload
* distinguish direct OTLP exports
* make restore verification resumable


### Documentation

* **backlog:** record wave 26 owner decisions and authorisations
* freeze hosted SPF authority contract
* park wave 26 blocked lanes
* reconcile wave 26 task evidence
* record restore proof
* record wave 27 owner decisions on the affected tasks


### Miscellaneous

* reconcile wave 26 evidence lanes
* scaffold chat callback bindings

## [0.1.1](https://github.com/trustheader/trustheader/compare/v0.1.0...v0.1.1) (2026-08-25)


### Bug Fixes

* allow stakeholder HTML downloads
* harden bounded processing paths
* keep wave prerequisites fail closed


### Documentation

* **backlog:** finalize MSS-0268 and MSS-0283, record morning unblocks
* describe six Worker topology
* reconcile operator guidance and decision boundaries


### Build & CI

* exclude the release-please manifest from biome formatting
* **MSS-0283:** drop the gh CLI dependency from the release inventory step


### Miscellaneous

* finalize proven wave 25 tasks
* finalize readiness gate repair
* finalize wave 25 evidence ledger
* **MSS-0289:** bind hosted asset storage
* **MSS-0316:** bind pending change workflow

## 0.1.0 (2026-08-25)


### Features

* add domain lifecycle management
* add domain management, verification and external authorisation
* add Lightkeep design foundation
* add operator report import and reprocess
* add product shell and assessment coordinator
* add report import and reprocess UI
* add SPF lookup budget remediation
* add wave 9 storage contracts
* **api:** add safe notification and metadata routes
* bound resolved archive retention
* clean up domain authorization records
* complete wave 12 email security surfaces
* complete wave 19 integration
* complete wave 20 ingest hardening
* deliver product reporting surfaces
* deliver wave 10 platform surfaces
* deliver wave 11 rollout and ingest foundations
* deliver wave 18 usability and evidence foundations
* integrate wave 13 security and export surfaces
* make ingest liveness observable
* merge with an existing DMARC record instead of replacing it
* mount alert management surfaces
* paginate source observations
* persist domain DNS snapshots
* reprocess retained triage payloads
* restore usable core product workflows
* scope alert email to an allowlisted verified recipient
* ship Lightkeep reporting surfaces
* **wave24:** deliver operations and inbound capabilities (MSS-0247)
* wire alert evaluation and email delivery
* wire durable alert coordination


### Bug Fixes

* accept a service token JWT, which carries no nbf claim
* accept bodyless POST and DELETE on the alert channel endpoints
* accept empty domain deletion streams
* accept TLS-RPT reports whose policy-type is no-policy-found
* announce each scheduled export download field separately
* **api:** align documented request bodies
* assert the download filename segment correctly
* bound retained reconciliation batches
* classify TLS reports without applied policy
* close wave 19 evidence gaps
* **coderabbit:** re-enable eslint, which the org baseline was muting
* detect DMARC failure report MIME parts
* do not describe a merged record as p=none when it retains a stronger policy
* fail closed for unauthenticated report analytics
* file nine defects found by using the deployed application
* filter authenticity baseline before limit
* harden wave 11 replay and rollout paths
* harden wave 18 policy and scheduling checks
* **ingest:** classify mailed TLS reports after MIME decode
* **ingest:** signal only terminal DLQ attempt
* keep echarts in one chunk so charts mount in production
* link new-sender alerts to source onboarding
* log the cause of an unverifiable DNS check and stop colouring it as failure
* make triage browser proof baseline-relative
* **MSS-0294:** restore wave 24 deployed-person gate
* **MSS-0294:** scope legacy mobile header rules
* never display or copy a DMARC record that would downgrade the policy
* normalize omitted SPF report scope
* persist authorization cleanup outcomes
* point the DNS resolver at an endpoint a Worker can actually reach
* preserve coordinator retry alarms
* preserve pre-versioned MTA-STS policy
* publish the authorisation record quoted so the zone editor does not flag it
* recognize RFC 8460 TLS report dates
* reconcile retained payload identities
* reconcile retained TLS JSON payloads
* register report authorization RPC worker
* rename terminal DLQ alert UID
* repair screened failure classifications
* resolve production D1 bindings
* resolve reprocessed triage payloads
* retain pre-RFC 9991 failure reports
* route DNSSEC wire queries correctly
* scope report triage to policy domain
* screen retained failure report siblings
* stop detaching the global fetch, which broke every outbound call
* stop the domain name colliding with row status text
* stream scheduled exports into R2 safely
* style a successful verification as success, not as a warning
* tenant-scope migration guards
* track vendored parser runtime


### Refactoring

* **client:** split product surfaces into one file per page
* rename the product from Lightkeep to TrustHeader


### Documentation

* assign the synthetic reporter roles to the acquired domains
* audit dependency and dataset licensing
* authorise the three ingest structural decisions wave 19 parked on
* **backlog:** close email delivery evidence
* **backlog:** close terminal DLQ live alert
* **backlog:** close wave 22 lanes
* **backlog:** dispatch wave 23 implementation lanes
* **backlog:** file self-host operations, evaluation, hosted BIMI, discovery, search, telemetry and audit follow-ups
* **backlog:** file the adjacent-capability sweep decisions
* **backlog:** file the deployed-instance visual audit into the Operations milestone
* **backlog:** open the Operations milestone from the product gap analysis
* **backlog:** point MSS-0244 at the existing dispatch implementations
* **backlog:** record documentation dispatch gate
* **backlog:** record wave 24 owner decisions and frozen seams
* **backlog:** retarget the sources rework at the category-norm model and file follow-ups
* **backlog:** scope the opt-in inbound mail analysis capability as milestone m-12
* **backlog:** start wave 23 implementation lanes
* close MSS-0081 on live evidence and record the domain-management gaps
* close operator report import
* close the documentation site task
* close the runner policy task and unpark the rate-limit scope
* close the seven alert and source-decision contract gaps wave 7 found
* close the wave 17 lanes that browser evidence now proves
* close wave 20 diagnostics lanes
* close wave 6 tracker state
* correct wave 16 lane totals
* file post-wave-20 findings on the unarmable no-report alarm
* file the defects the documentation pass found
* file two live alerting findings from post-wave verification
* finalize scoped triage proof
* finalize wave 17 lane boundaries
* finalize wave 18 task evidence
* format synthetic reporter plan
* freeze domain mutation, health, report import, source decisions and alerting
* freeze failure report storage, privacy and dispatch
* freeze raw archive retrieval, report evidence and selector health
* freeze the seams wave 8 parked on
* freeze wave 9 ingest seams
* land the completed TrustHeader design
* land the Lightkeep design handoff and its implementation backlog
* park legacy report evidence
* plan the synthetic reporter harness and its test domains
* publish a monitored security contact
* publish operator workflows
* re-render the fan-out protocol from agent-docs 711db6c
* record deployed triage reprocess proof
* record failure-report generation route and the parser defect it exposes
* record imported surface proof boundaries
* record live assessment history proof
* record owner decisions unblocking alerting, isolation, ingest and rate limiting
* record report UI proof boundary
* record the authorised disable of the echo alert channels
* record the four-domain live proof of DMARC merging
* record the live domain-verification proof and the fetch fault it exposed
* record the MSS-0153 backend merge landing and its remaining boundary
* record the owner's domain row layout decision
* record the wave 8 product, charting and responsive decisions
* record two failure-report defects found by a controlled generator
* record wave 15 production evidence
* record wave 6 authenticated proof pass
* record wave 7 alert boundaries
* record wave 9 lane state
* record what must be redone on every design re-export
* render the implementation-status badges as spans
* report wave 16
* require deployed workflows to discriminate, and fix the ordering that blocked them
* set the wave 9 goal
* track explanatory depth and usability as a running item
* track operator-published DNS records as a third publishing path
* track SPF conformance corpus adoption and the XML parser decision
* track the DMARC merge defect and record two live proofs
* track the domain edit and authorisation cleanup gaps as tasks
* track the persisted per-domain DNS snapshot as MSS-0158
* track TLS-RPT parse-warning noise and secondary resolver verification
* two registrations cover the five synthetic reporter roles


### Build & CI

* add multi-location rate-limit evidence
* deploy uploaded Worker version IDs
* dispatch documentation rebuilds
* pin every workflow job to the self-hosted runner pool
* skip restored stateful browser evidence
* wait for the deployed origin to serve this build before browser tests


### Security

* withdraw app DNS credential reach


### Miscellaneous

* add gitignored report-inbox drop folder and import UI task
* **backlog:** file ESLint to Biome migration task
* checkpoint Wave 9 alerting and parser boundaries
* close completed wave 21 lanes
* close MSS-0169
* close wave 21 liveness alarms
* close wave 23 tasks
* close wave 7 tier a
* file two wave 14 defects and unblock wave 15 lanes
* file wave 16 hardening tasks and unblock two dependents
* finalize wave 10 tracker
* finalize wave 12 evidence
* finalize wave 5 product surface
* freeze wave 11 lane contracts
* log the raw DNS resolver failure to identify an opaque fault
* migrate linting and formatting to Biome
* park wave 16 dependent chains
* process wave 10 and unpark on disproved blockers
* publish MTA-STS policy discovery and unblock AC6
* record authenticated API review findings
* record coordinator live proof boundary
* record MTA-STS deployment repair
* record new-sender evidence boundary
* record wave 11 decisions and unpark on them
* record wave 22 decisions and queue wave 23
* record webhook and email proof outcomes
* refresh Worker binding types
* track the design re-skin as its own task
* unblock wave 14 lanes on executed owner decisions
* unblock wave 21 parks and file the wiring gaps
* unpark on the chart repair and disproved telemetry finding
* unpark seven tasks on executed owner decisions
* untrack the wave 16 report
* **wave24:** finalize proven tracker items
