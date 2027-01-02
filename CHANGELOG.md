## [2.52.0](https://github.com/os-factory/har/compare/v2.51.0...v2.52.0) (2027-01-02)

### Features

* add pre-commit plugin ([#886](https://github.com/os-factory/har/issues/886)) ([16c3f7e](https://github.com/os-factory/har/commit/16c3f7e231071ca05085195cdd22160910748e8b))

## [2.51.0](https://github.com/os-factory/har/compare/v2.50.0...v2.51.0) (2027-01-02)

### Features

* add diff-cover plugin ([#884](https://github.com/os-factory/har/issues/884)) ([e9aaa9e](https://github.com/os-factory/har/commit/e9aaa9eed760c4bbfd0a8b4be105731d72d77fa0))

## [2.50.0](https://github.com/os-factory/har/compare/v2.49.0...v2.50.0) (2027-01-01)

### Features

* **plugins:** add the e2e plugin ([#883](https://github.com/os-factory/har/issues/883)) ([27e9b20](https://github.com/os-factory/har/commit/27e9b204e0132d652e1ff2905a6029e20098b167))

## [2.49.0](https://github.com/os-factory/har/compare/v2.48.0...v2.49.0) (2026-12-30)

### Features

* **kerno:** let a portal say where its API is ([#866](https://github.com/os-factory/har/issues/866)) ([0c19896](https://github.com/os-factory/har/commit/0c19896c746d88799f89164b4d15ebdc125f95a2)), closes [#865](https://github.com/os-factory/har/issues/865) [#856](https://github.com/os-factory/har/issues/856)
* **kerno:** say when uploads to a portal fail ([#874](https://github.com/os-factory/har/issues/874)) ([fc406b9](https://github.com/os-factory/har/commit/fc406b9f2cc4ba729a5fba971a1642c437aa0af2)), closes [#865](https://github.com/os-factory/har/issues/865) [#860](https://github.com/os-factory/har/issues/860) [#865](https://github.com/os-factory/har/issues/865)

### Bug Fixes

* **kerno:** count an upload as sent only on an ingest reply ([#869](https://github.com/os-factory/har/issues/869)) ([1f47a1b](https://github.com/os-factory/har/commit/1f47a1bab7eccfe20f71e12a4d6fe2c7a0d03be9)), closes [#865](https://github.com/os-factory/har/issues/865) [#861](https://github.com/os-factory/har/issues/861)
* **kerno:** do not report an unchecked API key as a login ([#870](https://github.com/os-factory/har/issues/870)) ([54ea573](https://github.com/os-factory/har/commit/54ea5732e420e38369eeac9c02ca48e001d76e60)), closes [#865](https://github.com/os-factory/har/issues/865) [#859](https://github.com/os-factory/har/issues/859)
* **kerno:** keep each login's own portal addresses ([#867](https://github.com/os-factory/har/issues/867)) ([8ec53f3](https://github.com/os-factory/har/commit/8ec53f3e3ecda7ffb11cdc27b740fa02b3f95983)), closes [#865](https://github.com/os-factory/har/issues/865) [#857](https://github.com/os-factory/har/issues/857)
* **kerno:** make --org name one login on several portals ([#871](https://github.com/os-factory/har/issues/871)) ([180a0b1](https://github.com/os-factory/har/commit/180a0b105ebd8d66946ec1eaf0793aa72a1d11f1)), closes [#865](https://github.com/os-factory/har/issues/865) [#863](https://github.com/os-factory/har/issues/863)
* **kerno:** name the portal in every hint to log in ([#872](https://github.com/os-factory/har/issues/872)) ([23b198d](https://github.com/os-factory/har/commit/23b198d113c3a6cc8eb4ea42e8d218c2b289fd4b)), closes [#865](https://github.com/os-factory/har/issues/865) [#864](https://github.com/os-factory/har/issues/864)
* **kerno:** renew an expired login on every portal ([#873](https://github.com/os-factory/har/issues/873)) ([7acf9e2](https://github.com/os-factory/har/commit/7acf9e2247ec27668dbf4c5652bb55ac073d21f4)), closes [#865](https://github.com/os-factory/har/issues/865) [#862](https://github.com/os-factory/har/issues/862)
* **kerno:** use HAR_PORTAL_TOKEN only for its own portal ([#868](https://github.com/os-factory/har/issues/868)) ([3058dd5](https://github.com/os-factory/har/commit/3058dd500008698f3562c8ddaa378fa82b743b05)), closes [#865](https://github.com/os-factory/har/issues/865) [#858](https://github.com/os-factory/har/issues/858)

## [2.48.0](https://github.com/os-factory/har/compare/v2.47.0...v2.48.0) (2026-12-30)

### Features

* **plugins:** add the WebdriverIO plugin ([#877](https://github.com/os-factory/har/issues/877)) ([08e60a0](https://github.com/os-factory/har/commit/08e60a04028130de77369f7f6f81b3363ec04ece))

## [2.47.0](https://github.com/os-factory/har/compare/v2.46.1...v2.47.0) (2026-12-30)

### Features

* **plugins:** add the Postman plugin ([#876](https://github.com/os-factory/har/issues/876)) ([4aedccf](https://github.com/os-factory/har/commit/4aedccff7cef388a93a8b05a149958f5e5540b96))

## [2.46.1](https://github.com/os-factory/har/compare/v2.46.0...v2.46.1) (2026-12-30)

### Bug Fixes

* **kerno:** renew an expired login, and say when uploads are refused ([#817](https://github.com/os-factory/har/issues/817)) ([f896f82](https://github.com/os-factory/har/commit/f896f8251e43cd50bba569969c49e31457c97b15))
* **plugin-ready:** keep fixture runs out of the developer's HAR settings ([#788](https://github.com/os-factory/har/issues/788)) ([936e58c](https://github.com/os-factory/har/commit/936e58c9414fc21637a1ea8700c29c18a5b28a25))

## [2.46.0](https://github.com/os-factory/har/compare/v2.45.0...v2.46.0) (2026-12-29)

### Features

* **cli:** add har env stop-services to stop a repo's shared services ([#797](https://github.com/os-factory/har/issues/797)) ([369fd04](https://github.com/os-factory/har/commit/369fd045370ab6aa64c15f1880004babf21c2e00)), closes [#795](https://github.com/os-factory/har/issues/795)

### Bug Fixes

* **harness:** stop when the repo's .gitignore hides HAR files ([#812](https://github.com/os-factory/har/issues/812)) ([40ef04c](https://github.com/os-factory/har/commit/40ef04c1a637c9d7bbc01702e9bba459475e6814))
* **plugins:** write plugin reports to the slot's work dir ([#807](https://github.com/os-factory/har/issues/807)) ([46afa3c](https://github.com/os-factory/har/commit/46afa3c050d89b97b5922720ebb1d820ef3c8d57))
* **proof:** don't copy the old proof note onto an amended commit ([#814](https://github.com/os-factory/har/issues/814)) ([9bb5e51](https://github.com/os-factory/har/commit/9bb5e51dee11aa037bc7521de68981e29f370f6e))
* **validations:** bind a commit only to a passing run ([#815](https://github.com/os-factory/har/issues/815)) ([18dbb3d](https://github.com/os-factory/har/commit/18dbb3d760cf8f4d288aa2650f0eaa12d610ade1))

## [2.45.0](https://github.com/os-factory/har/compare/v2.44.0...v2.45.0) (2026-12-29)

### Features

* **plugins:** add the Bombadil plugin ([#855](https://github.com/os-factory/har/issues/855)) ([b446c03](https://github.com/os-factory/har/commit/b446c03c80f2f71571df8e35ee6f8974ca630b1d))

## [2.44.0](https://github.com/os-factory/har/compare/v2.43.0...v2.44.0) (2026-12-28)

### Features

* **plugins:** add the Selenium plugin ([#854](https://github.com/os-factory/har/issues/854)) ([d131e9e](https://github.com/os-factory/har/commit/d131e9e1ea2ec752cb9177063312f80346560959))

## [2.43.0](https://github.com/os-factory/har/compare/v2.42.0...v2.43.0) (2026-12-28)

### Features

* add OWASP Dependency-Check plugin ([#853](https://github.com/os-factory/har/issues/853)) ([fa5230f](https://github.com/os-factory/har/commit/fa5230f1e968aabca553e784ae14ebd901d495a4))

## [2.42.0](https://github.com/os-factory/har/compare/v2.41.0...v2.42.0) (2026-12-28)

### Features

* add Kyverno plugin ([#852](https://github.com/os-factory/har/issues/852)) ([f52b638](https://github.com/os-factory/har/commit/f52b638bb35e3f81c35f9ed4ffab6082110d93db))

## [2.41.0](https://github.com/os-factory/har/compare/v2.40.0...v2.41.0) (2026-12-28)

### Features

* add SpotBugs plugin ([#850](https://github.com/os-factory/har/issues/850)) ([efd8579](https://github.com/os-factory/har/commit/efd8579c14db9a1aab41607fcb23c1455866adf6))

## [2.40.0](https://github.com/os-factory/har/compare/v2.39.0...v2.40.0) (2026-12-27)

### Features

* add JaCoCo plugin ([#848](https://github.com/os-factory/har/issues/848)) ([cf6d014](https://github.com/os-factory/har/commit/cf6d014eb7ed45b4f92f61b83c2535a0117a4f9a))

## [2.39.0](https://github.com/os-factory/har/compare/v2.38.0...v2.39.0) (2026-12-27)

### Features

* **sonarcloud:** support SonarQube Server, Maven and Gradle, and the sonarqube name ([#847](https://github.com/os-factory/har/issues/847)) ([1133a2b](https://github.com/os-factory/har/commit/1133a2bcee0a78b9aea604dbf87ea2c3020e5dc4))

## [2.38.0](https://github.com/os-factory/har/compare/v2.37.0...v2.38.0) (2026-12-26)

### Features

* **plugins:** add the ast-grep plugin, the repo's own structural code rules ([#846](https://github.com/os-factory/har/issues/846)) ([c9fdb35](https://github.com/os-factory/har/commit/c9fdb35815ea9188473c73bc4f8e1b2a11c4764e)), closes [#14199](https://github.com/os-factory/har/issues/14199)

## [2.37.0](https://github.com/os-factory/har/compare/v2.36.0...v2.37.0) (2026-12-26)

### Features

* **plugins:** add the Squawk plugin, unsafe Postgres migrations a change adds ([#845](https://github.com/os-factory/har/issues/845)) ([76f14e4](https://github.com/os-factory/har/commit/76f14e4f011314e016668ea155d2ac20fbdab686)), closes [#7527](https://github.com/os-factory/har/issues/7527) [#7970](https://github.com/os-factory/har/issues/7970) [#211](https://github.com/os-factory/har/issues/211)

## [2.36.0](https://github.com/os-factory/har/compare/v2.35.0...v2.36.0) (2026-12-26)

### Features

* **plugins:** add the TFLint plugin, Terraform lint with the repo's rulesets ([#844](https://github.com/os-factory/har/issues/844)) ([e0680a7](https://github.com/os-factory/har/commit/e0680a7392317d4ce8e434289163d3f038c111c3)), closes [#2519](https://github.com/os-factory/har/issues/2519) [#2512](https://github.com/os-factory/har/issues/2512) [#2522](https://github.com/os-factory/har/issues/2522) [#1327](https://github.com/os-factory/har/issues/1327)

## [2.35.0](https://github.com/os-factory/har/compare/v2.34.0...v2.35.0) (2026-12-26)

### Features

* **plugins:** add the Kubescape plugin, Kubernetes posture scan with CI's thresholds ([#843](https://github.com/os-factory/har/issues/843)) ([cc73e66](https://github.com/os-factory/har/commit/cc73e66d4797e8860400f90e7032398f562cbbb4)), closes [#911](https://github.com/os-factory/har/issues/911)

## [2.34.0](https://github.com/os-factory/har/compare/v2.33.0...v2.34.0) (2026-12-26)

### Features

* **plugins:** add the oasdiff plugin, breaking OpenAPI changes against the base branch ([#842](https://github.com/os-factory/har/issues/842)) ([d7a50ac](https://github.com/os-factory/har/commit/d7a50ac39d44bb2106a8e67fcf33325fc850fcdc)), closes [#34346](https://github.com/os-factory/har/issues/34346) [#34350](https://github.com/os-factory/har/issues/34350) [#15849](https://github.com/os-factory/har/issues/15849) [#15335](https://github.com/os-factory/har/issues/15335)

## [2.33.0](https://github.com/os-factory/har/compare/v2.32.0...v2.33.0) (2026-12-26)

### Features

* **plugins:** add the buf plugin, protobuf lint, format and breaking-change check ([#841](https://github.com/os-factory/har/issues/841)) ([e21bfe4](https://github.com/os-factory/har/commit/e21bfe45819af1cc663ab40bb4f010ecfeae822b)), closes [#14749](https://github.com/os-factory/har/issues/14749) [#14853](https://github.com/os-factory/har/issues/14853)

## [2.32.0](https://github.com/os-factory/har/compare/v2.31.0...v2.32.0) (2026-12-26)

### Features

* **plugins:** add the Conftest plugin, the repo's own Rego policies on config files ([#840](https://github.com/os-factory/har/issues/840)) ([35903f4](https://github.com/os-factory/har/commit/35903f4ba970c01c1a21c07f1cf61eeea4861077))

## [2.31.0](https://github.com/os-factory/har/compare/v2.30.9...v2.31.0) (2026-12-23)

### Features

* **hooks:** name pushed commits that have no proof ([#808](https://github.com/os-factory/har/issues/808)) ([6daa52c](https://github.com/os-factory/har/commit/6daa52cee52a084309c739b21540621b5596a121))
* **hooks:** name the files that differ from the last passing verify ([#800](https://github.com/os-factory/har/issues/800)) ([2d582f6](https://github.com/os-factory/har/commit/2d582f6bef37474a807b676fcfabfaab4c715016)), closes [#777](https://github.com/os-factory/har/issues/777)

### Bug Fixes

* **harness:** keep record folders out of git without editing .har/.gitignore ([#794](https://github.com/os-factory/har/issues/794)) ([adc8bbc](https://github.com/os-factory/har/commit/adc8bbc24b08dfc99b8ba68efbd8c5779ee382cc))
* **stages:** run stage commands in a non-login shell ([#804](https://github.com/os-factory/har/issues/804)) ([1787ab0](https://github.com/os-factory/har/commit/1787ab00e5538f62198047da93f8d628451c45d6))
* **toolchain:** pick Node from package.json devEngines.runtime ([#799](https://github.com/os-factory/har/issues/799)) ([f90a446](https://github.com/os-factory/har/commit/f90a446dd91df6250e4271359da26d5f9e79e1ac))
* **verify:** run slot stages with the slot's own harness.env ([#803](https://github.com/os-factory/har/issues/803)) ([0b80bfc](https://github.com/os-factory/har/commit/0b80bfc135900aab3e4c668a2e30e79adce1ce11)), closes [#611](https://github.com/os-factory/har/issues/611)

## [2.30.9](https://github.com/os-factory/har/compare/v2.30.8...v2.30.9) (2026-12-23)

### Bug Fixes

* **nuclei:** guide drops the shipped templates list when CI picks none ([#839](https://github.com/os-factory/har/issues/839)) ([b4f6c53](https://github.com/os-factory/har/commit/b4f6c53e361274d30ce8c95affce57dcce6aed9b)), closes [#838](https://github.com/os-factory/har/issues/838)

## [2.30.8](https://github.com/os-factory/har/compare/v2.30.7...v2.30.8) (2026-12-23)

### Bug Fixes

* **codeql:** leave HAR's slot file out of the scan, and take the version from CI's log ([#831](https://github.com/os-factory/har/issues/831)) ([c908f10](https://github.com/os-factory/har/commit/c908f10efbf227ae085705c1f49bd984fbd06087)), closes [#830](https://github.com/os-factory/har/issues/830)
* **shellcheck:** check named files whatever their extension, and skip symlinks ([#835](https://github.com/os-factory/har/issues/835)) ([072c675](https://github.com/os-factory/har/commit/072c67575b7de2ee442d190e246d037a6837b46c)), closes [#834](https://github.com/os-factory/har/issues/834)

## [2.30.7](https://github.com/os-factory/har/compare/v2.30.6...v2.30.7) (2026-12-23)

### Bug Fixes

* **osv-scanner:** drop --all-packages and raise the memory default to 4096 ([#827](https://github.com/os-factory/har/issues/827)) ([3d64779](https://github.com/os-factory/har/commit/3d64779f2993b5ee5c21eb1cfca941bb532ced71)), closes [#826](https://github.com/os-factory/har/issues/826)

## [2.30.6](https://github.com/os-factory/har/compare/v2.30.5...v2.30.6) (2026-12-23)

### Bug Fixes

* **grype:** stop when a Go repo is scanned without the Go toolchain ([#825](https://github.com/os-factory/har/issues/825)) ([0bdba68](https://github.com/os-factory/har/commit/0bdba68efaa1f0442441db0a8803aff257b3d2c1)), closes [#824](https://github.com/os-factory/har/issues/824)

## [2.30.5](https://github.com/os-factory/har/compare/v2.30.4...v2.30.5) (2026-12-23)

### Bug Fixes

* **checkov:** report external Terraform modules that an offline scan skips ([#823](https://github.com/os-factory/har/issues/823)) ([efefcb7](https://github.com/os-factory/har/commit/efefcb72b44970d182f02cb38549b860d565f723)), closes [#822](https://github.com/os-factory/har/issues/822)

## [2.30.4](https://github.com/os-factory/har/compare/v2.30.3...v2.30.4) (2026-12-23)

### Bug Fixes

* **codeql:** refuse a missing config file and read .har/ configs from the main checkout ([#821](https://github.com/os-factory/har/issues/821)) ([58870f5](https://github.com/os-factory/har/commit/58870f5a41d4785f463ef63b030a1bad193051e7)), closes [#820](https://github.com/os-factory/har/issues/820)

## [2.30.3](https://github.com/os-factory/har/compare/v2.30.2...v2.30.3) (2026-12-23)

### Bug Fixes

* **shellcheck:** clearer over-memory error, and a limit in the guide that works ([#819](https://github.com/os-factory/har/issues/819)) ([d919bcd](https://github.com/os-factory/har/commit/d919bcd13cf64e228c0795a37ebd230474a94f92)), closes [#818](https://github.com/os-factory/har/issues/818)

## [2.30.2](https://github.com/os-factory/har/compare/v2.30.1...v2.30.2) (2026-12-23)

### Bug Fixes

* **plugins:** read the documented health-check setting in Cypress and Playwright ([#790](https://github.com/os-factory/har/issues/790)) ([2021581](https://github.com/os-factory/har/commit/202158139d0bb15e6f2ad4d8b8e37cfa162a8df4)), closes [#785](https://github.com/os-factory/har/issues/785)

## [2.30.1](https://github.com/os-factory/har/compare/v2.30.0...v2.30.1) (2026-12-23)

### Bug Fixes

* **plugin-ready:** expand ${WORK_DIR} in sample case env ([#792](https://github.com/os-factory/har/issues/792)) ([5a7d57a](https://github.com/os-factory/har/commit/5a7d57ad714b70259d98786ccb4d5dbbc1ce696c))

## [2.30.0](https://github.com/os-factory/har/compare/v2.29.0...v2.30.0) (2026-12-22)

### Features

* **plugins:** plugins declare their own settings and docs page, so adding one edits no shared file ([#785](https://github.com/os-factory/har/issues/785)) ([d1cd223](https://github.com/os-factory/har/commit/d1cd223f28bc254f30a5045be0b055b828035d7d)), closes [#779](https://github.com/os-factory/har/issues/779) [#782](https://github.com/os-factory/har/issues/782) [#770](https://github.com/os-factory/har/issues/770) [os-factory/har-plugin#1](https://github.com/os-factory/har-plugin/issues/1) [#786](https://github.com/os-factory/har/issues/786) [#783](https://github.com/os-factory/har/issues/783) [#784](https://github.com/os-factory/har/issues/784)

## [2.29.0](https://github.com/os-factory/har/compare/v2.28.0...v2.29.0) (2026-12-22)

### Features

* **plugins:** add the OpenGrep plugin, a code scan with the repo's own rules ([#784](https://github.com/os-factory/har/issues/784)) ([2e112c4](https://github.com/os-factory/har/commit/2e112c4748bb4a4de068f25eb23ef61aa5568a0a))

## [2.28.0](https://github.com/os-factory/har/compare/v2.27.0...v2.28.0) (2026-12-22)

### Features

* **plugins:** add the Brakeman plugin, a Rails security scan stage ([#783](https://github.com/os-factory/har/issues/783)) ([285f4e1](https://github.com/os-factory/har/commit/285f4e17131ccf720fcea46f8ca52efbfb0580c4))

## [2.27.0](https://github.com/os-factory/har/compare/v2.26.0...v2.27.0) (2026-12-21)

### Features

* **plugins:** add the actionlint plugin, GitHub Actions workflow checks set up like the repo's CI ([#773](https://github.com/os-factory/har/issues/773)) ([db5c188](https://github.com/os-factory/har/commit/db5c18844f41999552a0f6fa400361bbcfcc5d8f))
* **plugins:** add the axe plugin, accessibility scans of the slot's app set up like the repo's CI ([#774](https://github.com/os-factory/har/issues/774)) ([2b1f869](https://github.com/os-factory/har/commit/2b1f869b4f8f6f050242b82dd94d21bd2f10bba9))
* **plugins:** add the Cloudsmith plugin, checking npm packages against the team's Cloudsmith policies ([#777](https://github.com/os-factory/har/issues/777)) ([3d783c1](https://github.com/os-factory/har/commit/3d783c19214d94f8e11881d1eeca5c872488ce1e))
* **plugins:** add the gosec plugin, a Go security scan run like the repo's CI ([#772](https://github.com/os-factory/har/issues/772)) ([d191456](https://github.com/os-factory/har/commit/d1914568dec44a330a47d178c3257367a2e27257))
* **plugins:** add the Knip plugin, an unused-code stage run like the repo's CI ([#776](https://github.com/os-factory/har/issues/776)) ([632bbb3](https://github.com/os-factory/har/commit/632bbb317fe7914e25f2b8c345d95f2b7a8f0562))
* **plugins:** add the Lighthouse CI plugin, a web-audit stage that runs lhci against the slot's app ([#775](https://github.com/os-factory/har/issues/775)) ([74b834b](https://github.com/os-factory/har/commit/74b834bc04f374fb6c66884bf18002bc2ae1b22c))
* **plugins:** add the Snyk plugin, Snyk Open Source, Code and IaC scans gated on the repo's threshold ([#771](https://github.com/os-factory/har/issues/771)) ([3fbae77](https://github.com/os-factory/har/commit/3fbae77f684bba54cb124609d8dbd77f59512eef))
* **plugins:** add the Wiz plugin, a wizcli scan gated by the team's Wiz policies ([#770](https://github.com/os-factory/har/issues/770)) ([b90ddf5](https://github.com/os-factory/har/commit/b90ddf5175e1e1cefb750d5fd1fd651535486e84))

## [2.26.0](https://github.com/os-factory/har/compare/v2.25.0...v2.26.0) (2026-12-21)

### Features

* **plugins:** remove the Kerno Validate plugin (BE-4034) ([#782](https://github.com/os-factory/har/issues/782)) ([6f44e5f](https://github.com/os-factory/har/commit/6f44e5f5e084951f62b34fd72616ad112f3ffc70)), closes [#770](https://github.com/os-factory/har/issues/770) [#777](https://github.com/os-factory/har/issues/777)

## [2.25.0](https://github.com/os-factory/har/compare/v2.24.0...v2.25.0) (2026-12-21)

### Features

* add Bandit plugin ([#755](https://github.com/os-factory/har/issues/755)) ([49395ad](https://github.com/os-factory/har/commit/49395ada5e8abae9b575bba31a3241c65583a7b8))
* add Checkov plugin ([#756](https://github.com/os-factory/har/issues/756)) ([da216b3](https://github.com/os-factory/har/commit/da216b3ee5239d46a3789a45c88e810a0e9ec1c6))
* add CodeQL plugin ([#754](https://github.com/os-factory/har/issues/754)) ([30e0d57](https://github.com/os-factory/har/commit/30e0d57f19d5f3e9aa33e7e7bed8fd6063094a70))
* add Grype plugin ([#757](https://github.com/os-factory/har/issues/757)) ([445cc3b](https://github.com/os-factory/har/commit/445cc3b34bb42bd816dfbb0c26cb0e10162da3b9))
* add Nuclei plugin ([#752](https://github.com/os-factory/har/issues/752)) ([76c0fd5](https://github.com/os-factory/har/commit/76c0fd58229f863b69de883f21f442aa105fc0f2))
* add OSV-Scanner plugin ([#753](https://github.com/os-factory/har/issues/753)) ([6513f9a](https://github.com/os-factory/har/commit/6513f9aa68f43620657af348f47179a391479736))
* add ShellCheck plugin ([#750](https://github.com/os-factory/har/issues/750)) ([8a38a29](https://github.com/os-factory/har/commit/8a38a29694663f2dc2fd05ef03259c53d85612e7))
* add TruffleHog plugin ([#758](https://github.com/os-factory/har/issues/758)) ([868dfa0](https://github.com/os-factory/har/commit/868dfa0ea65d38653557c8181879b9c29abb8e94))
* add zizmor plugin ([#751](https://github.com/os-factory/har/issues/751)) ([a036bd3](https://github.com/os-factory/har/commit/a036bd3612946a512b300231f92bac6bb92179d9))

## [2.24.0](https://github.com/os-factory/har/compare/v2.23.0...v2.24.0) (2026-12-21)

### Features

* add CodeRabbit code review plugin ([#760](https://github.com/os-factory/har/issues/760)) ([7f932ed](https://github.com/os-factory/har/commit/7f932ed75d982e210007906d38228fb77c926d10))

## [2.23.0](https://github.com/os-factory/har/compare/v2.22.0...v2.23.0) (2026-12-21)

### Features

* add Qodo local review plugin ([#744](https://github.com/os-factory/har/issues/744)) ([f0c9972](https://github.com/os-factory/har/commit/f0c9972d311cc08f5d60a0c223a84b26045936dd))

## [2.22.0](https://github.com/os-factory/har/compare/v2.21.0...v2.22.0) (2026-12-21)

### Features

* **hooks:** BE-3893 record every commit made past the commit gate ([#762](https://github.com/os-factory/har/issues/762)) ([f530068](https://github.com/os-factory/har/commit/f530068f162dcc6bfd2809add9c5962f4821d4a5)), closes [kernoio/becore#2753](https://github.com/kernoio/becore/issues/2753)

## [2.21.0](https://github.com/os-factory/har/compare/v2.20.1...v2.21.0) (2026-12-18)

### Features

* **attribution:** attribute each Claude Code subagent like its own session ([#722](https://github.com/os-factory/har/issues/722)) ([438fbac](https://github.com/os-factory/har/commit/438fbac6cc059ec421da61a118a8370cfc3c2705)), closes [#602](https://github.com/os-factory/har/issues/602) [os-factory/otel-hook#92](https://github.com/os-factory/otel-hook/issues/92)
* **kerno:** log in to several Kerno orgs at once, one org per repository ([#768](https://github.com/os-factory/har/issues/768)) ([c0dbad7](https://github.com/os-factory/har/commit/c0dbad7c1a3d088f8f1810fc9425fddcf836fe62))

## [2.20.1](https://github.com/os-factory/har/compare/v2.20.0...v2.20.1) (2026-12-18)

### Bug Fixes

* retry a ZAP proxy bind failure and report it immediately ([#742](https://github.com/os-factory/har/issues/742)) ([791a168](https://github.com/os-factory/har/commit/791a168898a2f323b85491e5814abdb867b7533b)), closes [#725](https://github.com/os-factory/har/issues/725)

## [2.20.0](https://github.com/os-factory/har/compare/v2.19.0...v2.20.0) (2026-12-18)

### Features

* **proof:** look proofs up in Kerno when the git notes lack one ([#761](https://github.com/os-factory/har/issues/761)) ([12bc9d4](https://github.com/os-factory/har/commit/12bc9d4c403594e15472dcf3f38f7057e799a0d8))

## [2.19.0](https://github.com/os-factory/har/compare/v2.18.0...v2.19.0) (2026-12-18)

### Features

* **control:** BE-3974 say verification pipelines in Mission Control ([#746](https://github.com/os-factory/har/issues/746)) ([8d92924](https://github.com/os-factory/har/commit/8d92924a48dc962f567a2a279d9e531e5f65f93e)), closes [#743](https://github.com/os-factory/har/issues/743) [#745](https://github.com/os-factory/har/issues/745) [#747](https://github.com/os-factory/har/issues/747) [#743](https://github.com/os-factory/har/issues/743)
* **mcp:** BE-3972 rename the pipeline tools, with a clear error for old names ([#745](https://github.com/os-factory/har/issues/745)) ([f231da5](https://github.com/os-factory/har/commit/f231da5c9197a27f6f39ccb3ff77006c28368e66)), closes [#743](https://github.com/os-factory/har/issues/743) [#746](https://github.com/os-factory/har/issues/746) [#747](https://github.com/os-factory/har/issues/747) [#743](https://github.com/os-factory/har/issues/743) [#743](https://github.com/os-factory/har/issues/743)

## [2.18.0](https://github.com/os-factory/har/compare/v2.17.1...v2.18.0) (2026-12-18)

### Features

* **cli:** BE-3971 add har pipeline and --pipeline, keep har line working ([#743](https://github.com/os-factory/har/issues/743)) ([1912be8](https://github.com/os-factory/har/commit/1912be8219152530268745c7a578c8506eb7d779)), closes [#745](https://github.com/os-factory/har/issues/745) [#746](https://github.com/os-factory/har/issues/746) [#747](https://github.com/os-factory/har/issues/747) [#727](https://github.com/os-factory/har/issues/727) [#745](https://github.com/os-factory/har/issues/745) [#747](https://github.com/os-factory/har/issues/747) [#746](https://github.com/os-factory/har/issues/746)

### Bug Fixes

* **plugin-ready:** check that har env launch accepts every setting a plugin documents ([#759](https://github.com/os-factory/har/issues/759)) ([f8a090c](https://github.com/os-factory/har/commit/f8a090cd4e78c16ffd7fc7b85075525e58453624)), closes [#752](https://github.com/os-factory/har/issues/752) [#750](https://github.com/os-factory/har/issues/750) [#751](https://github.com/os-factory/har/issues/751) [#753](https://github.com/os-factory/har/issues/753) [#754](https://github.com/os-factory/har/issues/754) [#755](https://github.com/os-factory/har/issues/755) [#756](https://github.com/os-factory/har/issues/756) [#757](https://github.com/os-factory/har/issues/757) [#758](https://github.com/os-factory/har/issues/758)

## [2.17.1](https://github.com/os-factory/har/compare/v2.17.0...v2.17.1) (2026-12-16)

### Bug Fixes

* **proof:** BE-3963 hash the verify pipeline's program for the har-verify-full policy digest ([#741](https://github.com/os-factory/har/issues/741)) ([31fb895](https://github.com/os-factory/har/commit/31fb8956498579256a46f1f0982e71084b780a7e)), closes [#700](https://github.com/os-factory/har/issues/700) [#739](https://github.com/os-factory/har/issues/739)

## [2.17.0](https://github.com/os-factory/har/compare/v2.16.0...v2.17.0) (2026-12-16)

### Features

* **lines:** HAR 2.1, factory lines replace verification pipelines ([#700](https://github.com/os-factory/har/issues/700)) ([9fe8661](https://github.com/os-factory/har/commit/9fe86613e53b24d04407c9d50aa15cc8165aae60)), closes [#686](https://github.com/os-factory/har/issues/686) [#688](https://github.com/os-factory/har/issues/688) [#693](https://github.com/os-factory/har/issues/693) [#695](https://github.com/os-factory/har/issues/695) [#686](https://github.com/os-factory/har/issues/686) [#688](https://github.com/os-factory/har/issues/688) [#693](https://github.com/os-factory/har/issues/693) [#695](https://github.com/os-factory/har/issues/695) [#701](https://github.com/os-factory/har/issues/701) [kernoio/becore#2727](https://github.com/kernoio/becore/issues/2727) [kernoio/becore#2727](https://github.com/kernoio/becore/issues/2727)

## [2.16.0](https://github.com/os-factory/har/compare/v2.15.1...v2.16.0) (2026-12-15)

### Features

* **proof:** publish proofs without pushing refs by hand, and let CI wait for them ([#731](https://github.com/os-factory/har/issues/731)) ([1948c9f](https://github.com/os-factory/har/commit/1948c9f5dc139ae539413d5891cb8479220adb9b)), closes [#720](https://github.com/os-factory/har/issues/720) [#721](https://github.com/os-factory/har/issues/721) [os-factory/factory-commits#21](https://github.com/os-factory/factory-commits/issues/21)

## [2.15.1](https://github.com/os-factory/har/compare/v2.15.0...v2.15.1) (2026-12-15)

### Bug Fixes

* **kerno:** connect goes to production and no longer offers the dev portal ([#719](https://github.com/os-factory/har/issues/719)) ([aa1e296](https://github.com/os-factory/har/commit/aa1e296332f6073410d77172551dd00800ae750c)), closes [#262](https://github.com/os-factory/har/issues/262)

## [2.15.0](https://github.com/os-factory/har/compare/v2.14.0...v2.15.0) (2026-12-15)

### Features

* plugin-ready factory line for bundled plugins ([#718](https://github.com/os-factory/har/issues/718)) ([830b4b1](https://github.com/os-factory/har/commit/830b4b19fa2c0b910f94d4591ca86ff98414e758))

## [2.14.0](https://github.com/os-factory/har/compare/v2.13.1...v2.14.0) (2026-12-14)

### Features

* **attribution:** worktree work contexts and automatic attempts for orchestrating sessions ([#691](https://github.com/os-factory/har/issues/691)) ([e0e9610](https://github.com/os-factory/har/commit/e0e9610792419d6d7051ed20805e8a9b5f7d0d3d)), closes [#565](https://github.com/os-factory/har/issues/565) [#602](https://github.com/os-factory/har/issues/602)

## [2.13.1](https://github.com/os-factory/har/compare/v2.13.0...v2.13.1) (2026-12-12)

### Bug Fixes

* **kerno:** default portal URL drops /har ([#516](https://github.com/os-factory/har/issues/516)) ([15321e6](https://github.com/os-factory/har/commit/15321e62a6bc5a77deb4f6471bee3f2ffd16762e))
* **zap:** scan only the slot's app ([#709](https://github.com/os-factory/har/issues/709)) ([56c1b3f](https://github.com/os-factory/har/commit/56c1b3fe8965f0839d3d4470ce975a0b6fc8d5c6)), closes [#708](https://github.com/os-factory/har/issues/708) [#708](https://github.com/os-factory/har/issues/708)

## [2.13.0](https://github.com/os-factory/har/compare/v2.12.0...v2.13.0) (2026-12-12)

### Features

* add OWASP ZAP plugin ([#708](https://github.com/os-factory/har/issues/708)) ([e513352](https://github.com/os-factory/har/commit/e5133528783ac125863dcbc5e0d51165810b4459))
* **kerno:** styled login confirmation page for har kerno connect (BE-3895) ([#692](https://github.com/os-factory/har/issues/692)) ([b2e2db1](https://github.com/os-factory/har/commit/b2e2db17fdc3b7b54d084d4354696685897c3ace))

### Bug Fixes

* teardown frees the worktree status sees (BE-3890) ([#694](https://github.com/os-factory/har/issues/694)) ([43eab9a](https://github.com/os-factory/har/commit/43eab9afc7741c0aedcb4098aa645a72ab92cbe7))

## [2.12.0](https://github.com/os-factory/har/compare/v2.11.0...v2.12.0) (2026-12-12)

### Features

* run slot actions from har tui (launch, verify, complete, teardown) ([#707](https://github.com/os-factory/har/issues/707)) ([7364740](https://github.com/os-factory/har/commit/736474010567f83876bc3eb94c66bc0086a7dc23))

## [2.11.0](https://github.com/os-factory/har/compare/v2.10.0...v2.11.0) (2026-12-11)

### Features

* add Hadolint plugin ([#697](https://github.com/os-factory/har/issues/697)) ([7f87268](https://github.com/os-factory/har/commit/7f872686f17a11baa024276f0d00e0e9cf9fd6df))

## [2.10.0](https://github.com/os-factory/har/compare/v2.9.0...v2.10.0) (2026-12-11)

### Features

* add har tui, a k9s-style terminal UI over every HAR project ([#703](https://github.com/os-factory/har/issues/703)) ([c72b7c2](https://github.com/os-factory/har/commit/c72b7c2624f5ee2f6343167da77dcce5d6d5012d))

## [2.9.0](https://github.com/os-factory/har/compare/v2.8.0...v2.9.0) (2026-12-11)

### Features

* **lines:** send each team line's required policy to Kerno (BE-3925) ([#701](https://github.com/os-factory/har/issues/701)) ([be42155](https://github.com/os-factory/har/commit/be42155025cbc0a6feba53d29a3ab49db09cbaca))

## [2.8.0](https://github.com/os-factory/har/compare/v2.7.0...v2.8.0) (2026-12-11)

### Features

* add har env status --watch ([#696](https://github.com/os-factory/har/issues/696)) ([7b4dd6f](https://github.com/os-factory/har/commit/7b4dd6fe84c50c349aac9942bbd99f01e312f875))

## [2.7.0](https://github.com/os-factory/har/compare/v2.6.1...v2.7.0) (2026-12-09)

### Features

* **lines:** line engine, and har env verify runs the verify line (BE-3851–3853, BE-3856–3858) ([#670](https://github.com/os-factory/har/issues/670)) ([e4e7164](https://github.com/os-factory/har/commit/e4e7164255e24a9a2768aacb23b915f22c7b8818)), closes [#684](https://github.com/os-factory/har/issues/684) [#684](https://github.com/os-factory/har/issues/684) [#686](https://github.com/os-factory/har/issues/686)

## [2.6.1](https://github.com/os-factory/har/compare/v2.6.0...v2.6.1) (2026-12-08)

### Bug Fixes

* agree onboarding on commit-before-launch and Mission Control ([#635](https://github.com/os-factory/har/issues/635)) ([1301560](https://github.com/os-factory/har/commit/13015601327f6659167791e6cfb35d22ee0a2044)), closes [#614](https://github.com/os-factory/har/issues/614) [#655](https://github.com/os-factory/har/issues/655) [#664](https://github.com/os-factory/har/issues/664) [#634](https://github.com/os-factory/har/issues/634)

## [2.6.0](https://github.com/os-factory/har/compare/v2.5.0...v2.6.0) (2026-12-08)

### Features

* rename har hq to har kerno ([#682](https://github.com/os-factory/har/issues/682)) ([1e49105](https://github.com/os-factory/har/commit/1e4910509a0b85a2bdc69a4007f7a886183cdbdc))

### Bug Fixes

* **ingest:** FactoryRun carries its repository, and backfill keeps a run's attempt ([#690](https://github.com/os-factory/har/issues/690)) ([47ab427](https://github.com/os-factory/har/commit/47ab42726df01c486bf5bff22e7789d6b39b8a74))

## [2.5.0](https://github.com/os-factory/har/compare/v2.4.3...v2.5.0) (2026-12-08)

### Features

* add SonarQube Cloud plugin ([#687](https://github.com/os-factory/har/issues/687)) ([781a270](https://github.com/os-factory/har/commit/781a270eaa9b01ef94fd8aede23c575405bea9a0))

## [2.4.3](https://github.com/os-factory/har/compare/v2.4.2...v2.4.3) (2026-12-08)

### Bug Fixes

* send the work unit outcome in the ingest v2 WorkUnit record ([#685](https://github.com/os-factory/har/issues/685)) ([3036097](https://github.com/os-factory/har/commit/3036097e8c075ff2cbd8bd3b6208cbf85a361fcc)), closes [#352](https://github.com/os-factory/har/issues/352)

## [2.4.2](https://github.com/os-factory/har/compare/v2.4.1...v2.4.2) (2026-12-08)

### Bug Fixes

* **crash-report:** Quieter Sentry and clearer --line errors (FE-2194, FE-2195, BE-3880) ([#671](https://github.com/os-factory/har/issues/671)) ([25a09ce](https://github.com/os-factory/har/commit/25a09cecf41c6bdb0d73857b6e77929f659419f8))

## [2.4.1](https://github.com/os-factory/har/compare/v2.4.0...v2.4.1) (2026-12-07)

### Bug Fixes

* install the commit gate hooks when the gate is recorded but this clone has none ([#680](https://github.com/os-factory/har/issues/680)) ([7b64330](https://github.com/os-factory/har/commit/7b64330057aba21f6a5f434a20bf5c20f8f92067)), closes [#656](https://github.com/os-factory/har/issues/656) [#541](https://github.com/os-factory/har/issues/541) [#656](https://github.com/os-factory/har/issues/656) [#588](https://github.com/os-factory/har/issues/588) [#541](https://github.com/os-factory/har/issues/541) [#651](https://github.com/os-factory/har/issues/651) [#541](https://github.com/os-factory/har/issues/541)

## [2.4.0](https://github.com/os-factory/har/compare/v2.3.0...v2.4.0) (2026-12-07)

### Features

* **plugins:** ticket-review plugin, check a change against its ticket's acceptance criteria ([#574](https://github.com/os-factory/har/issues/574)) ([fa62adf](https://github.com/os-factory/har/commit/fa62adf704d8efcf17f71e8092ecd779b3c86e9a))

## [2.3.0](https://github.com/os-factory/har/compare/v2.2.2...v2.3.0) (2026-12-07)

### Features

* low-noise har env maintain upgrades (three-way template merge), running-slot upgrade warning, har upgrade ([#668](https://github.com/os-factory/har/issues/668)) ([b782521](https://github.com/os-factory/har/commit/b782521374459b389cd1609b81e5e95af68cd4c7))

## [2.2.2](https://github.com/os-factory/har/compare/v2.2.1...v2.2.2) (2026-12-07)

### Bug Fixes

* make har env maintain keep init choices, record only on --finalize, and leave no diff on a plain run ([#665](https://github.com/os-factory/har/issues/665)) ([dec08b6](https://github.com/os-factory/har/commit/dec08b600e9ec36064d93dfde2f8bd126f84b619)), closes [#588](https://github.com/os-factory/har/issues/588) [640/#651](https://github.com/640/har/issues/651) [#560](https://github.com/os-factory/har/issues/560) [#588](https://github.com/os-factory/har/issues/588)

## [2.2.1](https://github.com/os-factory/har/compare/v2.2.0...v2.2.1) (2026-12-07)

### Bug Fixes

* gate commits and keep records out of a slot of an uncommitted harness ([#667](https://github.com/os-factory/har/issues/667)) ([f69c36c](https://github.com/os-factory/har/commit/f69c36c95a6aa8b8dddf5d98a9a32ae921321d28)), closes [#253](https://github.com/os-factory/har/issues/253) [#551](https://github.com/os-factory/har/issues/551) [#598](https://github.com/os-factory/har/issues/598)

## [2.2.0](https://github.com/os-factory/har/compare/v2.1.0...v2.2.0) (2026-12-06)

### Features

* draw har onboard as a git graph, with telemetry and proof previews ([#664](https://github.com/os-factory/har/issues/664)) ([d065486](https://github.com/os-factory/har/commit/d06548603091a0f0de944c94c805eef318c9938f))

## [2.1.0](https://github.com/os-factory/har/compare/v2.0.1...v2.1.0) (2026-12-04)

### Features

* detect verification plugins at onboarding instead of asking ([#661](https://github.com/os-factory/har/issues/661)) ([#662](https://github.com/os-factory/har/issues/662)) ([ff08993](https://github.com/os-factory/har/commit/ff08993f74dca130e4e2733bf98a2958345a2769))

## [2.0.1](https://github.com/os-factory/har/compare/v2.0.0...v2.0.1) (2026-12-04)

### Bug Fixes

* stop asking to install HAR skills during onboarding ([#663](https://github.com/os-factory/har/issues/663)) ([cb46db7](https://github.com/os-factory/har/commit/cb46db7ffc65d636bcacd06995948e4950e6da84))

## [2.0.0](https://github.com/os-factory/har/compare/v1.43.0...v2.0.0) (2026-12-04)

### ⚠ BREAKING CHANGES

* HAR 2.0.0, standard OpenTelemetry and Factory Commits proofs (#658)
* HAR 2.0.0, standard OpenTelemetry and Factory Commits proofs (#460)

### Features

* ask before turning on the commit gate, proofs and telemetry in onboard and maintain ([#651](https://github.com/os-factory/har/issues/651)) ([490570f](https://github.com/os-factory/har/commit/490570faca823b81798ff7fb55b6f648c0070796)), closes [#640](https://github.com/os-factory/har/issues/640) [#641](https://github.com/os-factory/har/issues/641) [#588](https://github.com/os-factory/har/issues/588) [#588](https://github.com/os-factory/har/issues/588) [#650](https://github.com/os-factory/har/issues/650) [#650](https://github.com/os-factory/har/issues/650) [#650](https://github.com/os-factory/har/issues/650)
* **control:** Mission Control v2, the reference ingest v2 receiver ([#529](https://github.com/os-factory/har/issues/529)) ([d2a5af9](https://github.com/os-factory/har/commit/d2a5af920b6994312dfed22ef15ae004050d2523)), closes [#540](https://github.com/os-factory/har/issues/540)
* **control:** show Factory Commits proofs on the work unit page ([#520](https://github.com/os-factory/har/issues/520)) ([50a0ca9](https://github.com/os-factory/har/commit/50a0ca9a412d741da28830b811a7ae8782ccfaf6)), closes [#348](https://github.com/os-factory/har/issues/348)
* derive the verification trace id from factory-run, add session context and ingest v2 schemas ([#527](https://github.com/os-factory/har/issues/527)) ([eb82461](https://github.com/os-factory/har/commit/eb82461716662a91367290b2dbd82776fc9496fe)), closes [#526](https://github.com/os-factory/har/issues/526) [os-factory/factory-commits#16](https://github.com/os-factory/factory-commits/issues/16)
* HAR 2.0.0, standard OpenTelemetry and Factory Commits proofs ([#460](https://github.com/os-factory/har/issues/460)) ([c6fae67](https://github.com/os-factory/har/commit/c6fae679a3f8680d00f97437a9ef08639e761ca6)), closes [#416](https://github.com/os-factory/har/issues/416) [#415](https://github.com/os-factory/har/issues/415) [#417](https://github.com/os-factory/har/issues/417) [#419](https://github.com/os-factory/har/issues/419) [#418](https://github.com/os-factory/har/issues/418) [#422](https://github.com/os-factory/har/issues/422) [#424](https://github.com/os-factory/har/issues/424) [#420](https://github.com/os-factory/har/issues/420) [#421](https://github.com/os-factory/har/issues/421) [#423](https://github.com/os-factory/har/issues/423) [#425](https://github.com/os-factory/har/issues/425) [#426](https://github.com/os-factory/har/issues/426) [#427](https://github.com/os-factory/har/issues/427) [#428](https://github.com/os-factory/har/issues/428) [#429](https://github.com/os-factory/har/issues/429) [#430](https://github.com/os-factory/har/issues/430) [#464](https://github.com/os-factory/har/issues/464) [#469](https://github.com/os-factory/har/issues/469) [#470](https://github.com/os-factory/har/issues/470) [#471](https://github.com/os-factory/har/issues/471) [#481](https://github.com/os-factory/har/issues/481) [factory-commits#13](https://github.com/os-factory/factory-commits/issues/13) [#482](https://github.com/os-factory/har/issues/482) [#483](https://github.com/os-factory/har/issues/483) [#459](https://github.com/os-factory/har/issues/459)
* HAR 2.0.0, standard OpenTelemetry and Factory Commits proofs ([#658](https://github.com/os-factory/har/issues/658)) ([690408c](https://github.com/os-factory/har/commit/690408cb7cb79b10d58d898e0f1901f2b489a93b)), closes [#460](https://github.com/os-factory/har/issues/460) [#646](https://github.com/os-factory/har/issues/646)
* one destination list, send records, proofs and evidence to every receiver directly ([#530](https://github.com/os-factory/har/issues/530)) ([74cea1e](https://github.com/os-factory/har/commit/74cea1e49de7cc8b85705d45b85558241a449a97)), closes [#540](https://github.com/os-factory/har/issues/540)
* otel-hook is the only Claude Code source; the CLI speaks only v2 ([#539](https://github.com/os-factory/har/issues/539)) ([f8a907a](https://github.com/os-factory/har/commit/f8a907afb90ce1dd0efc5514dc5502bcf746ff7e)), closes [#540](https://github.com/os-factory/har/issues/540)
* **proof:** carry proofs across patch-identical rebases ([#577](https://github.com/os-factory/har/issues/577)) ([bd532b0](https://github.com/os-factory/har/commit/bd532b07179839db9018e2be706604c7e8570740)), closes [#575](https://github.com/os-factory/har/issues/575) [#576](https://github.com/os-factory/har/issues/576)
* **proof:** install git factory under ~/.har ([#579](https://github.com/os-factory/har/issues/579)) ([bede841](https://github.com/os-factory/har/commit/bede841ee160d9e8f2f161dfbf29ea1af6c04b6c))
* seven-step onboarding flow shared with env maintain ([#655](https://github.com/os-factory/har/issues/655)) ([c166e48](https://github.com/os-factory/har/commit/c166e489387bb9ac1a5b141b8bef9852587d56d4)), closes [#653](https://github.com/os-factory/har/issues/653) [#654](https://github.com/os-factory/har/issues/654)
* stages time out, and a stage killed by a signal fails instead of passing ([#568](https://github.com/os-factory/har/issues/568)) ([4d0c926](https://github.com/os-factory/har/commit/4d0c926f9cde7edc0566c9419a1d011a851f7b96))
* **telemetry:** direct export to every destination with otel-hook 0.9.0 ([#504](https://github.com/os-factory/har/issues/504)) ([476fdd7](https://github.com/os-factory/har/commit/476fdd7b4630b5f491cf42d43a80bea2066b410d)), closes [os-factory/otel-hook#54](https://github.com/os-factory/otel-hook/issues/54) [#416](https://github.com/os-factory/har/issues/416) [#485](https://github.com/os-factory/har/issues/485) [#485](https://github.com/os-factory/har/issues/485)
* **telemetry:** fan out at the producer, Mission Control is one destination ([#522](https://github.com/os-factory/har/issues/522)) ([45649c1](https://github.com/os-factory/har/commit/45649c1d568e4bd8c2be72e7474fb8c68b9a4def)), closes [#519](https://github.com/os-factory/har/issues/519) [#470](https://github.com/os-factory/har/issues/470)
* write session segments, record session refs and stage evidence on the factory run ([#528](https://github.com/os-factory/har/issues/528)) ([595af7c](https://github.com/os-factory/har/commit/595af7c5ab4b9f35254bb851a811f78dc42fe2cc)), closes [#540](https://github.com/os-factory/har/issues/540)

### Bug Fixes

* a slot's runs and validations land in the main checkout, whatever the cwd ([#569](https://github.com/os-factory/har/issues/569)) ([66b99df](https://github.com/os-factory/har/commit/66b99df5b8211ca5a2d2c90c86cd737ceb4e54ff)), closes [#253](https://github.com/os-factory/har/issues/253) [#331](https://github.com/os-factory/har/issues/331)
* add onboarded repos to the Mission Control sync selection ([#634](https://github.com/os-factory/har/issues/634)) ([1149a32](https://github.com/os-factory/har/commit/1149a329b9e86d596ce2839336c5adcaeab833c0)), closes [#563](https://github.com/os-factory/har/issues/563)
* ask before telemetry is stored or hooked on a first run ([#653](https://github.com/os-factory/har/issues/653)) ([5aa6781](https://github.com/os-factory/har/commit/5aa6781d41a19e8fbda58d4302cca63c2216ba22))
* ask before writing agent settings, and add har telemetry uninstall ([#649](https://github.com/os-factory/har/issues/649)) ([d27a68f](https://github.com/os-factory/har/commit/d27a68fdf471654389d64c404fe2e5b97b224870)), closes [#642](https://github.com/os-factory/har/issues/642) [#640](https://github.com/os-factory/har/issues/640) [#641](https://github.com/os-factory/har/issues/641) [#641](https://github.com/os-factory/har/issues/641) [#640](https://github.com/os-factory/har/issues/640) [#641](https://github.com/os-factory/har/issues/641)
* **control:** a work unit is active only while a live slot backs it ([#570](https://github.com/os-factory/har/issues/570)) ([3bf9c7b](https://github.com/os-factory/har/commit/3bf9c7bd71b680164ac2838a8a6f95906b689897)), closes [#555](https://github.com/os-factory/har/issues/555)
* **control:** ingest v2 correctness, and URL filters that update without a server round trip ([#550](https://github.com/os-factory/har/issues/550)) ([6546b77](https://github.com/os-factory/har/commit/6546b77d34568b732e4e1b57a7daa61665bac9ad)), closes [#416](https://github.com/os-factory/har/issues/416)
* evidence 501 no longer stalls an ingest queue; hosted receiver data is sent only under the consent it was queued with ([#548](https://github.com/os-factory/har/issues/548)) ([ec3c554](https://github.com/os-factory/har/commit/ec3c554246a73c9210f8947f9cf9c54e2f9bbb28)), closes [#416](https://github.com/os-factory/har/issues/416)
* **hooks:** wire husky-managed hooks and verify an uncommitted harness ([#596](https://github.com/os-factory/har/issues/596)) ([912afec](https://github.com/os-factory/har/commit/912afec6406ee79d8c4cf37cb0b99e4852fe97e6))
* hq disconnect stops agent telemetry, no evidence at usage scope, drop the 1.x cloud upload, otel-hook 0.14.1 ([#552](https://github.com/os-factory/har/issues/552)) ([bcf2043](https://github.com/os-factory/har/commit/bcf20436aacce50408d0c9c850a96654ebdb42bf)), closes [#416](https://github.com/os-factory/har/issues/416) [otel-hook#79](https://github.com/os-factory/otel-hook/issues/79) [#540](https://github.com/os-factory/har/issues/540) [#549](https://github.com/os-factory/har/issues/549)
* **hq:** keep every checkout of a remote registered with HAR HQ ([#619](https://github.com/os-factory/har/issues/619)) ([53ce91a](https://github.com/os-factory/har/commit/53ce91aaf72c357f4b5873fd67a4660f5cc6ab63)), closes [#612](https://github.com/os-factory/har/issues/612)
* **hq:** send a repository's earlier runs when it is chosen for HAR HQ ([#632](https://github.com/os-factory/har/issues/632)) ([2178dca](https://github.com/os-factory/har/commit/2178dca5873ec675fb41f7ec242478ee762e6ffd))
* **ingest:** send factory lines, line gate runs and failed runs' evidence to HAR HQ ([#573](https://github.com/os-factory/har/issues/573)) ([628cb57](https://github.com/os-factory/har/commit/628cb5705ecc9e77e1da15cf0023e14a3fba2c59))
* issues found in the 2.0.0 acceptance run ([#555](https://github.com/os-factory/har/issues/555)) ([945dc98](https://github.com/os-factory/har/commit/945dc986768d1e515d91dbd85a58dc7f32f05c39))
* keep a second CLI off the shared Mission Control and smooth the first run ([#654](https://github.com/os-factory/har/issues/654)) ([2717b9b](https://github.com/os-factory/har/commit/2717b9bb8466b3a89b551a68cfdf8a8dc46111b9))
* make Factory Commits proofs strictly opt-in ([#648](https://github.com/os-factory/har/issues/648)) ([b17a9e8](https://github.com/os-factory/har/commit/b17a9e87394205a13b97ae1436a0ade965ff7626)), closes [#643](https://github.com/os-factory/har/issues/643)
* pin otel-hook 0.15.1 (forked sessions no longer double-count copied history) ([#637](https://github.com/os-factory/har/issues/637)) ([0e8adcf](https://github.com/os-factory/har/commit/0e8adcf188011bdc262ab00511c4a993e9e5cdc7))
* print every launch banner line, not only the telemetry ones ([#636](https://github.com/os-factory/har/issues/636)) ([8264c51](https://github.com/os-factory/har/commit/8264c519c3aa5d6444fcd12ad09ddba2d9180300)), closes [#580](https://github.com/os-factory/har/issues/580) [#581](https://github.com/os-factory/har/issues/581) [#580](https://github.com/os-factory/har/issues/580) [#581](https://github.com/os-factory/har/issues/581)
* **proof:** enforce L1 on ranges, note HEAD on re-verify, read the mode from the main checkout ([#521](https://github.com/os-factory/har/issues/521)) ([093a5bf](https://github.com/os-factory/har/commit/093a5bf2bbb2e652400f13b2221a5b42998728a3))
* report hooks as inactive when core.hooksPath does not exist ([#627](https://github.com/os-factory/har/issues/627)) ([1e32a35](https://github.com/os-factory/har/commit/1e32a35390a3f262c23fd94aa19ebed0b0413154)), closes [#600](https://github.com/os-factory/har/issues/600)
* say when a factory proof names no work unit, and document when it does ([#626](https://github.com/os-factory/har/issues/626)) ([12394fc](https://github.com/os-factory/har/commit/12394fce07116278c5f3cb2793105a74f23c397c)), closes [#581](https://github.com/os-factory/har/issues/581)
* scope unscoped agent logs to the slot ([#586](https://github.com/os-factory/har/issues/586)) ([#631](https://github.com/os-factory/har/issues/631)) ([b86eeac](https://github.com/os-factory/har/commit/b86eeac46e7663e5534f6e38751021a79db48e22))
* show managed tool versions in the launch banner and pin them exactly ([#625](https://github.com/os-factory/har/issues/625)) ([d4827c5](https://github.com/os-factory/har/commit/d4827c55ae0fe2bbc60d832b06ee8919b5318ac7)), closes [#580](https://github.com/os-factory/har/issues/580)
* **status:** show only the current session's last verify ([#603](https://github.com/os-factory/har/issues/603)) ([4612beb](https://github.com/os-factory/har/commit/4612bebbd220ede59db9cf04a8154f9de66d0838)), closes [#601](https://github.com/os-factory/har/issues/601)
* stop claiming the commit gate is active when the hooks dir is missing ([#628](https://github.com/os-factory/har/issues/628)) ([685adcb](https://github.com/os-factory/har/commit/685adcba59f251fd7b5ffcd8e495199fdff487b1)), closes [#627](https://github.com/os-factory/har/issues/627)
* stop pointing agents at removed harness scripts ([#633](https://github.com/os-factory/har/issues/633)) ([d5a7a1a](https://github.com/os-factory/har/commit/d5a7a1ab28638decaa22e4a131a8e6caf0618a31)), closes [#564](https://github.com/os-factory/har/issues/564) [#591](https://github.com/os-factory/har/issues/591) [#564](https://github.com/os-factory/har/issues/564) [#591](https://github.com/os-factory/har/issues/591)
* stop retried telemetry writes from pinning Mission Control ([#630](https://github.com/os-factory/har/issues/630)) ([13d8f09](https://github.com/os-factory/har/commit/13d8f09500bcac16473870602ddc39f796baabf3))
* **sync:** keep every HQ sync request under the portal's limits on 2.0 ([#502](https://github.com/os-factory/har/issues/502)) ([867cee4](https://github.com/os-factory/har/commit/867cee423abf1e1da1ae918ef93b7bd0544cb224)), closes [#480](https://github.com/os-factory/har/issues/480) [#501](https://github.com/os-factory/har/issues/501) [#480](https://github.com/os-factory/har/issues/480) [#1](https://github.com/os-factory/har/issues/1) [#480](https://github.com/os-factory/har/issues/480)
* **sync:** sync HAR HQ when Mission Control is down ([#501](https://github.com/os-factory/har/issues/501)) ([acf9c78](https://github.com/os-factory/har/commit/acf9c787b346d15c2c60d4c2eee8655da915603a)), closes [#369](https://github.com/os-factory/har/issues/369) [#416](https://github.com/os-factory/har/issues/416)
* **telemetry:** install otel-hook 0.14.2 ([#578](https://github.com/os-factory/har/issues/578)) ([c794e4d](https://github.com/os-factory/har/commit/c794e4de455d7e3968e39d39517548ee72061ead)), closes [os-factory/otel-hook#81](https://github.com/os-factory/otel-hook/issues/81)
* **telemetry:** restore the session profile in Claude Code hooks ([#485](https://github.com/os-factory/har/issues/485)) ([77da2f4](https://github.com/os-factory/har/commit/77da2f48dac0db77cf7b58dc09ba7b78ef5a5b87)), closes [#484](https://github.com/os-factory/har/issues/484) [os-factory/otel-hook#62](https://github.com/os-factory/otel-hook/issues/62)
* unblock setting HAR up from a git worktree ([#598](https://github.com/os-factory/har/issues/598)) ([1fe6e29](https://github.com/os-factory/har/commit/1fe6e29cf836c05b3c145a08f0944993539939b8)), closes [#569](https://github.com/os-factory/har/issues/569) [#253](https://github.com/os-factory/har/issues/253) [#569](https://github.com/os-factory/har/issues/569) [#569](https://github.com/os-factory/har/issues/569) [#253](https://github.com/os-factory/har/issues/253) [#551](https://github.com/os-factory/har/issues/551) [#551](https://github.com/os-factory/har/issues/551) [#569](https://github.com/os-factory/har/issues/569)
* **verify:** one factory run per verify so a failed run is kept ([#604](https://github.com/os-factory/har/issues/604)) ([57d3fb5](https://github.com/os-factory/har/commit/57d3fb5b1656b53eadae70c2971cc3eea5b1994f)), closes [#595](https://github.com/os-factory/har/issues/595)
* **verify:** run the work dir's harness definition, so the proof describes the tree it attests ([#620](https://github.com/os-factory/har/issues/620)) ([50becee](https://github.com/os-factory/har/commit/50becee940f6f67b80fe20189ca228245fd234b9)), closes [#611](https://github.com/os-factory/har/issues/611) [#598](https://github.com/os-factory/har/issues/598)

### Reverts

* **launch:** stop copying an uncommitted harness into the session worktree ([#599](https://github.com/os-factory/har/issues/599)) ([8b7c757](https://github.com/os-factory/har/commit/8b7c757f349b30ba0a8e061ffd2447fb6bce3826)), closes [#551](https://github.com/os-factory/har/issues/551) [#598](https://github.com/os-factory/har/issues/598) [#596](https://github.com/os-factory/har/issues/596)

## [2.0.0-next.23](https://github.com/os-factory/har/compare/v2.0.0-next.22...v2.0.0-next.23) (2026-12-04)

### Features

* seven-step onboarding flow shared with env maintain ([#655](https://github.com/os-factory/har/issues/655)) ([c166e48](https://github.com/os-factory/har/commit/c166e489387bb9ac1a5b141b8bef9852587d56d4)), closes [#653](https://github.com/os-factory/har/issues/653) [#654](https://github.com/os-factory/har/issues/654)

## [2.0.0-next.22](https://github.com/os-factory/har/compare/v2.0.0-next.21...v2.0.0-next.22) (2026-12-04)

### Bug Fixes

* ask before telemetry is stored or hooked on a first run ([#653](https://github.com/os-factory/har/issues/653)) ([5aa6781](https://github.com/os-factory/har/commit/5aa6781d41a19e8fbda58d4302cca63c2216ba22))
* keep a second CLI off the shared Mission Control and smooth the first run ([#654](https://github.com/os-factory/har/issues/654)) ([2717b9b](https://github.com/os-factory/har/commit/2717b9bb8466b3a89b551a68cfdf8a8dc46111b9))

## [2.0.0-next.21](https://github.com/os-factory/har/compare/v2.0.0-next.20...v2.0.0-next.21) (2026-12-03)

### Features

* ask before turning on the commit gate, proofs and telemetry in onboard and maintain ([#651](https://github.com/os-factory/har/issues/651)) ([490570f](https://github.com/os-factory/har/commit/490570faca823b81798ff7fb55b6f648c0070796)), closes [#640](https://github.com/os-factory/har/issues/640) [#641](https://github.com/os-factory/har/issues/641) [#588](https://github.com/os-factory/har/issues/588) [#588](https://github.com/os-factory/har/issues/588) [#650](https://github.com/os-factory/har/issues/650) [#650](https://github.com/os-factory/har/issues/650) [#650](https://github.com/os-factory/har/issues/650)

## [2.0.0-next.20](https://github.com/os-factory/har/compare/v2.0.0-next.19...v2.0.0-next.20) (2026-12-03)

### Bug Fixes

* ask before writing agent settings, and add har telemetry uninstall ([#649](https://github.com/os-factory/har/issues/649)) ([d27a68f](https://github.com/os-factory/har/commit/d27a68fdf471654389d64c404fe2e5b97b224870)), closes [#642](https://github.com/os-factory/har/issues/642) [#640](https://github.com/os-factory/har/issues/640) [#641](https://github.com/os-factory/har/issues/641) [#641](https://github.com/os-factory/har/issues/641) [#640](https://github.com/os-factory/har/issues/640) [#641](https://github.com/os-factory/har/issues/641)
* make Factory Commits proofs strictly opt-in ([#648](https://github.com/os-factory/har/issues/648)) ([b17a9e8](https://github.com/os-factory/har/commit/b17a9e87394205a13b97ae1436a0ade965ff7626)), closes [#643](https://github.com/os-factory/har/issues/643)

## [2.0.0-next.19](https://github.com/os-factory/har/compare/v2.0.0-next.18...v2.0.0-next.19) (2026-12-03)

### Bug Fixes

* pin otel-hook 0.15.1 (forked sessions no longer double-count copied history) ([#637](https://github.com/os-factory/har/issues/637)) ([0e8adcf](https://github.com/os-factory/har/commit/0e8adcf188011bdc262ab00511c4a993e9e5cdc7))
* print every launch banner line, not only the telemetry ones ([#636](https://github.com/os-factory/har/issues/636)) ([8264c51](https://github.com/os-factory/har/commit/8264c519c3aa5d6444fcd12ad09ddba2d9180300)), closes [#580](https://github.com/os-factory/har/issues/580) [#581](https://github.com/os-factory/har/issues/581) [#580](https://github.com/os-factory/har/issues/580) [#581](https://github.com/os-factory/har/issues/581)

## [2.0.0-next.18](https://github.com/os-factory/har/compare/v2.0.0-next.17...v2.0.0-next.18) (2026-12-03)

### Bug Fixes

* add onboarded repos to the Mission Control sync selection ([#634](https://github.com/os-factory/har/issues/634)) ([1149a32](https://github.com/os-factory/har/commit/1149a329b9e86d596ce2839336c5adcaeab833c0)), closes [#563](https://github.com/os-factory/har/issues/563)
* **hq:** send a repository's earlier runs when it is chosen for HAR HQ ([#632](https://github.com/os-factory/har/issues/632)) ([2178dca](https://github.com/os-factory/har/commit/2178dca5873ec675fb41f7ec242478ee762e6ffd))
* scope unscoped agent logs to the slot ([#586](https://github.com/os-factory/har/issues/586)) ([#631](https://github.com/os-factory/har/issues/631)) ([b86eeac](https://github.com/os-factory/har/commit/b86eeac46e7663e5534f6e38751021a79db48e22))
* stop pointing agents at removed harness scripts ([#633](https://github.com/os-factory/har/issues/633)) ([d5a7a1a](https://github.com/os-factory/har/commit/d5a7a1ab28638decaa22e4a131a8e6caf0618a31)), closes [#564](https://github.com/os-factory/har/issues/564) [#591](https://github.com/os-factory/har/issues/591) [#564](https://github.com/os-factory/har/issues/564) [#591](https://github.com/os-factory/har/issues/591)
* stop retried telemetry writes from pinning Mission Control ([#630](https://github.com/os-factory/har/issues/630)) ([13d8f09](https://github.com/os-factory/har/commit/13d8f09500bcac16473870602ddc39f796baabf3))
* unblock setting HAR up from a git worktree ([#598](https://github.com/os-factory/har/issues/598)) ([1fe6e29](https://github.com/os-factory/har/commit/1fe6e29cf836c05b3c145a08f0944993539939b8)), closes [#569](https://github.com/os-factory/har/issues/569) [#253](https://github.com/os-factory/har/issues/253) [#569](https://github.com/os-factory/har/issues/569) [#569](https://github.com/os-factory/har/issues/569) [#253](https://github.com/os-factory/har/issues/253) [#551](https://github.com/os-factory/har/issues/551) [#551](https://github.com/os-factory/har/issues/551) [#569](https://github.com/os-factory/har/issues/569)

## [2.0.0-next.17](https://github.com/os-factory/har/compare/v2.0.0-next.16...v2.0.0-next.17) (2026-12-03)

### Bug Fixes

* report hooks as inactive when core.hooksPath does not exist ([#627](https://github.com/os-factory/har/issues/627)) ([1e32a35](https://github.com/os-factory/har/commit/1e32a35390a3f262c23fd94aa19ebed0b0413154)), closes [#600](https://github.com/os-factory/har/issues/600)
* say when a factory proof names no work unit, and document when it does ([#626](https://github.com/os-factory/har/issues/626)) ([12394fc](https://github.com/os-factory/har/commit/12394fce07116278c5f3cb2793105a74f23c397c)), closes [#581](https://github.com/os-factory/har/issues/581)
* show managed tool versions in the launch banner and pin them exactly ([#625](https://github.com/os-factory/har/issues/625)) ([d4827c5](https://github.com/os-factory/har/commit/d4827c55ae0fe2bbc60d832b06ee8919b5318ac7)), closes [#580](https://github.com/os-factory/har/issues/580)
* stop claiming the commit gate is active when the hooks dir is missing ([#628](https://github.com/os-factory/har/issues/628)) ([685adcb](https://github.com/os-factory/har/commit/685adcba59f251fd7b5ffcd8e495199fdff487b1)), closes [#627](https://github.com/os-factory/har/issues/627)

## [2.0.0-next.16](https://github.com/os-factory/har/compare/v2.0.0-next.15...v2.0.0-next.16) (2026-12-03)

### Bug Fixes

* **hq:** keep every checkout of a remote registered with HAR HQ ([#619](https://github.com/os-factory/har/issues/619)) ([53ce91a](https://github.com/os-factory/har/commit/53ce91aaf72c357f4b5873fd67a4660f5cc6ab63)), closes [#612](https://github.com/os-factory/har/issues/612)
* **verify:** run the work dir's harness definition, so the proof describes the tree it attests ([#620](https://github.com/os-factory/har/issues/620)) ([50becee](https://github.com/os-factory/har/commit/50becee940f6f67b80fe20189ca228245fd234b9)), closes [#611](https://github.com/os-factory/har/issues/611) [#598](https://github.com/os-factory/har/issues/598)

## [2.0.0-next.15](https://github.com/os-factory/har/compare/v2.0.0-next.14...v2.0.0-next.15) (2026-12-02)

### Bug Fixes

* **verify:** one factory run per verify so a failed run is kept ([#604](https://github.com/os-factory/har/issues/604)) ([57d3fb5](https://github.com/os-factory/har/commit/57d3fb5b1656b53eadae70c2971cc3eea5b1994f)), closes [#595](https://github.com/os-factory/har/issues/595)

## [2.0.0-next.14](https://github.com/os-factory/har/compare/v2.0.0-next.13...v2.0.0-next.14) (2026-12-02)

### Bug Fixes

* **status:** show only the current session's last verify ([#603](https://github.com/os-factory/har/issues/603)) ([4612beb](https://github.com/os-factory/har/commit/4612bebbd220ede59db9cf04a8154f9de66d0838)), closes [#601](https://github.com/os-factory/har/issues/601)

## [2.0.0-next.13](https://github.com/os-factory/har/compare/v2.0.0-next.12...v2.0.0-next.13) (2026-12-02)

### Bug Fixes

* **hooks:** wire husky-managed hooks and verify an uncommitted harness ([#596](https://github.com/os-factory/har/issues/596)) ([912afec](https://github.com/os-factory/har/commit/912afec6406ee79d8c4cf37cb0b99e4852fe97e6))

### Reverts

* **launch:** stop copying an uncommitted harness into the session worktree ([#599](https://github.com/os-factory/har/issues/599)) ([8b7c757](https://github.com/os-factory/har/commit/8b7c757f349b30ba0a8e061ffd2447fb6bce3826)), closes [#551](https://github.com/os-factory/har/issues/551) [#598](https://github.com/os-factory/har/issues/598) [#596](https://github.com/os-factory/har/issues/596)

## [2.0.0-next.12](https://github.com/os-factory/har/compare/v2.0.0-next.11...v2.0.0-next.12) (2026-12-02)

### Features

* **proof:** carry proofs across patch-identical rebases ([#577](https://github.com/os-factory/har/issues/577)) ([bd532b0](https://github.com/os-factory/har/commit/bd532b07179839db9018e2be706604c7e8570740)), closes [#575](https://github.com/os-factory/har/issues/575) [#576](https://github.com/os-factory/har/issues/576)
* **proof:** install git factory under ~/.har ([#579](https://github.com/os-factory/har/issues/579)) ([bede841](https://github.com/os-factory/har/commit/bede841ee160d9e8f2f161dfbf29ea1af6c04b6c))
* stages time out, and a stage killed by a signal fails instead of passing ([#568](https://github.com/os-factory/har/issues/568)) ([4d0c926](https://github.com/os-factory/har/commit/4d0c926f9cde7edc0566c9419a1d011a851f7b96))

### Bug Fixes

* a slot's runs and validations land in the main checkout, whatever the cwd ([#569](https://github.com/os-factory/har/issues/569)) ([66b99df](https://github.com/os-factory/har/commit/66b99df5b8211ca5a2d2c90c86cd737ceb4e54ff)), closes [#253](https://github.com/os-factory/har/issues/253) [#331](https://github.com/os-factory/har/issues/331)
* **control:** a work unit is active only while a live slot backs it ([#570](https://github.com/os-factory/har/issues/570)) ([3bf9c7b](https://github.com/os-factory/har/commit/3bf9c7bd71b680164ac2838a8a6f95906b689897)), closes [#555](https://github.com/os-factory/har/issues/555)
* **ingest:** send factory lines, line gate runs and failed runs' evidence to HAR HQ ([#573](https://github.com/os-factory/har/issues/573)) ([628cb57](https://github.com/os-factory/har/commit/628cb5705ecc9e77e1da15cf0023e14a3fba2c59))
* **telemetry:** install otel-hook 0.14.2 ([#578](https://github.com/os-factory/har/issues/578)) ([c794e4d](https://github.com/os-factory/har/commit/c794e4de455d7e3968e39d39517548ee72061ead)), closes [os-factory/otel-hook#81](https://github.com/os-factory/otel-hook/issues/81)

## [2.0.0-next.11](https://github.com/os-factory/har/compare/v2.0.0-next.10...v2.0.0-next.11) (2026-12-01)

### Bug Fixes

* issues found in the 2.0.0 acceptance run ([#555](https://github.com/os-factory/har/issues/555)) ([945dc98](https://github.com/os-factory/har/commit/945dc986768d1e515d91dbd85a58dc7f32f05c39))

## [2.0.0-next.10](https://github.com/os-factory/har/compare/v2.0.0-next.9...v2.0.0-next.10) (2026-11-30)

### Bug Fixes

* **control:** ingest v2 correctness, and URL filters that update without a server round trip ([#550](https://github.com/os-factory/har/issues/550)) ([6546b77](https://github.com/os-factory/har/commit/6546b77d34568b732e4e1b57a7daa61665bac9ad)), closes [#416](https://github.com/os-factory/har/issues/416)

## [2.0.0-next.9](https://github.com/os-factory/har/compare/v2.0.0-next.8...v2.0.0-next.9) (2026-11-30)

### Bug Fixes

* hq disconnect stops agent telemetry, no evidence at usage scope, drop the 1.x cloud upload, otel-hook 0.14.1 ([#552](https://github.com/os-factory/har/issues/552)) ([bcf2043](https://github.com/os-factory/har/commit/bcf20436aacce50408d0c9c850a96654ebdb42bf)), closes [#416](https://github.com/os-factory/har/issues/416) [otel-hook#79](https://github.com/os-factory/otel-hook/issues/79) [#540](https://github.com/os-factory/har/issues/540) [#549](https://github.com/os-factory/har/issues/549)

## [2.0.0-next.8](https://github.com/os-factory/har/compare/v2.0.0-next.7...v2.0.0-next.8) (2026-11-30)

### Bug Fixes

* evidence 501 no longer stalls an ingest queue; hosted receiver data is sent only under the consent it was queued with ([#548](https://github.com/os-factory/har/issues/548)) ([ec3c554](https://github.com/os-factory/har/commit/ec3c554246a73c9210f8947f9cf9c54e2f9bbb28)), closes [#416](https://github.com/os-factory/har/issues/416)

## [2.0.0-next.7](https://github.com/os-factory/har/compare/v2.0.0-next.6...v2.0.0-next.7) (2026-11-26)

### Features

* **control:** Mission Control v2, the reference ingest v2 receiver ([#529](https://github.com/os-factory/har/issues/529)) ([d2a5af9](https://github.com/os-factory/har/commit/d2a5af920b6994312dfed22ef15ae004050d2523)), closes [#540](https://github.com/os-factory/har/issues/540)
* one destination list, send records, proofs and evidence to every receiver directly ([#530](https://github.com/os-factory/har/issues/530)) ([74cea1e](https://github.com/os-factory/har/commit/74cea1e49de7cc8b85705d45b85558241a449a97)), closes [#540](https://github.com/os-factory/har/issues/540)
* otel-hook is the only Claude Code source; the CLI speaks only v2 ([#539](https://github.com/os-factory/har/issues/539)) ([f8a907a](https://github.com/os-factory/har/commit/f8a907afb90ce1dd0efc5514dc5502bcf746ff7e)), closes [#540](https://github.com/os-factory/har/issues/540)
* write session segments, record session refs and stage evidence on the factory run ([#528](https://github.com/os-factory/har/issues/528)) ([595af7c](https://github.com/os-factory/har/commit/595af7c5ab4b9f35254bb851a811f78dc42fe2cc)), closes [#540](https://github.com/os-factory/har/issues/540)

## [2.0.0-next.6](https://github.com/os-factory/har/compare/v2.0.0-next.5...v2.0.0-next.6) (2026-11-26)

### Features

* derive the verification trace id from factory-run, add session context and ingest v2 schemas ([#527](https://github.com/os-factory/har/issues/527)) ([eb82461](https://github.com/os-factory/har/commit/eb82461716662a91367290b2dbd82776fc9496fe)), closes [#526](https://github.com/os-factory/har/issues/526) [os-factory/factory-commits#16](https://github.com/os-factory/factory-commits/issues/16)

## [2.0.0-next.5](https://github.com/os-factory/har/compare/v2.0.0-next.4...v2.0.0-next.5) (2026-11-25)

### Features

* **telemetry:** fan out at the producer, Mission Control is one destination ([#522](https://github.com/os-factory/har/issues/522)) ([45649c1](https://github.com/os-factory/har/commit/45649c1d568e4bd8c2be72e7474fb8c68b9a4def)), closes [#519](https://github.com/os-factory/har/issues/519) [#470](https://github.com/os-factory/har/issues/470)

## [2.0.0-next.4](https://github.com/os-factory/har/compare/v2.0.0-next.3...v2.0.0-next.4) (2026-11-25)

### Features

* **control:** show Factory Commits proofs on the work unit page ([#520](https://github.com/os-factory/har/issues/520)) ([50a0ca9](https://github.com/os-factory/har/commit/50a0ca9a412d741da28830b811a7ae8782ccfaf6)), closes [#348](https://github.com/os-factory/har/issues/348)

### Bug Fixes

* **proof:** enforce L1 on ranges, note HEAD on re-verify, read the mode from the main checkout ([#521](https://github.com/os-factory/har/issues/521)) ([093a5bf](https://github.com/os-factory/har/commit/093a5bf2bbb2e652400f13b2221a5b42998728a3))

## [2.0.0-next.3](https://github.com/os-factory/har/compare/v2.0.0-next.2...v2.0.0-next.3) (2026-11-25)

### Features

* **telemetry:** direct export to every destination with otel-hook 0.9.0 ([#504](https://github.com/os-factory/har/issues/504)) ([476fdd7](https://github.com/os-factory/har/commit/476fdd7b4630b5f491cf42d43a80bea2066b410d)), closes [os-factory/otel-hook#54](https://github.com/os-factory/otel-hook/issues/54) [#416](https://github.com/os-factory/har/issues/416) [#485](https://github.com/os-factory/har/issues/485) [#485](https://github.com/os-factory/har/issues/485)

### Bug Fixes

* **sync:** keep every HQ sync request under the portal's limits on 2.0 ([#502](https://github.com/os-factory/har/issues/502)) ([867cee4](https://github.com/os-factory/har/commit/867cee423abf1e1da1ae918ef93b7bd0544cb224)), closes [#480](https://github.com/os-factory/har/issues/480) [#501](https://github.com/os-factory/har/issues/501) [#480](https://github.com/os-factory/har/issues/480) [#1](https://github.com/os-factory/har/issues/1) [#480](https://github.com/os-factory/har/issues/480)
* **sync:** sync HAR HQ when Mission Control is down ([#501](https://github.com/os-factory/har/issues/501)) ([acf9c78](https://github.com/os-factory/har/commit/acf9c787b346d15c2c60d4c2eee8655da915603a)), closes [#369](https://github.com/os-factory/har/issues/369) [#416](https://github.com/os-factory/har/issues/416)

## [2.0.0-next.2](https://github.com/os-factory/har/compare/v2.0.0-next.1...v2.0.0-next.2) (2026-11-24)

### Bug Fixes

* **telemetry:** restore the session profile in Claude Code hooks ([#485](https://github.com/os-factory/har/issues/485)) ([77da2f4](https://github.com/os-factory/har/commit/77da2f48dac0db77cf7b58dc09ba7b78ef5a5b87)), closes [#484](https://github.com/os-factory/har/issues/484) [os-factory/otel-hook#62](https://github.com/os-factory/otel-hook/issues/62)

## [2.0.0-next.1](https://github.com/os-factory/har/compare/v1.30.2...v2.0.0-next.1) (2026-11-24)

### ⚠ BREAKING CHANGES

* HAR 2.0.0, standard OpenTelemetry and Factory Commits proofs (#460)

### Features

* HAR 2.0.0, standard OpenTelemetry and Factory Commits proofs ([#460](https://github.com/os-factory/har/issues/460)) ([c6fae67](https://github.com/os-factory/har/commit/c6fae679a3f8680d00f97437a9ef08639e761ca6)), closes [#416](https://github.com/os-factory/har/issues/416) [#415](https://github.com/os-factory/har/issues/415) [#417](https://github.com/os-factory/har/issues/417) [#419](https://github.com/os-factory/har/issues/419) [#418](https://github.com/os-factory/har/issues/418) [#422](https://github.com/os-factory/har/issues/422) [#424](https://github.com/os-factory/har/issues/424) [#420](https://github.com/os-factory/har/issues/420) [#421](https://github.com/os-factory/har/issues/421) [#423](https://github.com/os-factory/har/issues/423) [#425](https://github.com/os-factory/har/issues/425) [#426](https://github.com/os-factory/har/issues/426) [#427](https://github.com/os-factory/har/issues/427) [#428](https://github.com/os-factory/har/issues/428) [#429](https://github.com/os-factory/har/issues/429) [#430](https://github.com/os-factory/har/issues/430) [#464](https://github.com/os-factory/har/issues/464) [#469](https://github.com/os-factory/har/issues/469) [#470](https://github.com/os-factory/har/issues/470) [#471](https://github.com/os-factory/har/issues/471) [#481](https://github.com/os-factory/har/issues/481) [factory-commits#13](https://github.com/os-factory/factory-commits/issues/13) [#482](https://github.com/os-factory/har/issues/482) [#483](https://github.com/os-factory/har/issues/483) [#459](https://github.com/os-factory/har/issues/459)

### Bug Fixes

* **control:** read slot status once per sync and skip the usage check when nothing is sent ([#452](https://github.com/os-factory/har/issues/452)) ([fd0784d](https://github.com/os-factory/har/commit/fd0784d32266c6fd2f30f0ab2bd41d66e1b6b8ca))

## [1.43.0](https://github.com/os-factory/har/compare/v1.42.0...v1.43.0) (2026-12-03)

### Features

* **cli:** report CLI and MCP errors to Sentry (FE-2181) ([#597](https://github.com/os-factory/har/issues/597)) ([cf7f173](https://github.com/os-factory/har/commit/cf7f17389482635350b243adc7c71c5a1df2bc12))

## [1.42.0](https://github.com/os-factory/har/compare/v1.41.0...v1.42.0) (2026-11-30)

### Features

* **lines:** har line require marks team lines as required ([#542](https://github.com/os-factory/har/issues/542)) ([e22a36a](https://github.com/os-factory/har/commit/e22a36af9f9b9e1323da677195ba4a716db1a4c3))

## [1.41.0](https://github.com/os-factory/har/compare/v1.40.0...v1.41.0) (2026-11-30)

### Features

* **lines:** show line scope everywhere and filter har line list by scope ([#538](https://github.com/os-factory/har/issues/538)) ([02ee7d9](https://github.com/os-factory/har/commit/02ee7d98b17dfba21d16af37d223625cad58a1a2)), closes [#537](https://github.com/os-factory/har/issues/537) [#536](https://github.com/os-factory/har/issues/536) [#533](https://github.com/os-factory/har/issues/533)

## [1.40.0](https://github.com/os-factory/har/compare/v1.39.0...v1.40.0) (2026-11-30)

### Features

* **lines:** har line promote moves a personal line to team scope ([#537](https://github.com/os-factory/har/issues/537)) ([4481306](https://github.com/os-factory/har/commit/4481306225327ffb6bb4c0de42ae6ac812a20ff9)), closes [#536](https://github.com/os-factory/har/issues/536) [#533](https://github.com/os-factory/har/issues/533)

## [1.39.0](https://github.com/os-factory/har/compare/v1.38.0...v1.39.0) (2026-11-30)

### Features

* **lines:** resolve personal lines from the main checkout inside worktree slots ([#536](https://github.com/os-factory/har/issues/536)) ([83dc1f2](https://github.com/os-factory/har/commit/83dc1f283d7b7f0d017827fe3617657af21a3b98)), closes [#533](https://github.com/os-factory/har/issues/533) [#533](https://github.com/os-factory/har/issues/533)

## [1.38.0](https://github.com/os-factory/har/compare/v1.37.0...v1.38.0) (2026-11-30)

### Features

* **stages:** gitignored stage overlay for personal lines ([#533](https://github.com/os-factory/har/issues/533)) ([8a114a5](https://github.com/os-factory/har/commit/8a114a59157554053952bb404f948add56d88c1b)), closes [#515](https://github.com/os-factory/har/issues/515) [#515](https://github.com/os-factory/har/issues/515) [#515](https://github.com/os-factory/har/issues/515) [#515](https://github.com/os-factory/har/issues/515)

## [1.37.0](https://github.com/os-factory/har/compare/v1.36.0...v1.37.0) (2026-11-26)

### Features

* **hq:** connect with a Kerno portal API key ([#524](https://github.com/os-factory/har/issues/524)) ([8628387](https://github.com/os-factory/har/commit/8628387847906847af6ccce321e567d7dcf051a1)), closes [kernoio/becore#2539](https://github.com/kernoio/becore/issues/2539)

## [1.36.0](https://github.com/os-factory/har/compare/v1.35.0...v1.36.0) (2026-11-26)

### Features

* **lines:** record line gate runs and sync factory lines to the portal ([#517](https://github.com/os-factory/har/issues/517)) ([4b6a573](https://github.com/os-factory/har/commit/4b6a573feb57024d7bb3fbf88fffc86bd7f146c5)), closes [#515](https://github.com/os-factory/har/issues/515)

## [1.35.0](https://github.com/os-factory/har/compare/v1.34.0...v1.35.0) (2026-11-26)

### Features

* **lines:** add personal scope for factory lines ([#515](https://github.com/os-factory/har/issues/515)) ([c9fbcaf](https://github.com/os-factory/har/commit/c9fbcafa3e17350de27c36d73422d787f6536319)), closes [#479](https://github.com/os-factory/har/issues/479)

## [1.34.0](https://github.com/os-factory/har/compare/v1.33.0...v1.34.0) (2026-11-25)

### Features

* **verify:** offer installed line gates after har env verify ([#479](https://github.com/os-factory/har/issues/479)) ([5cf936d](https://github.com/os-factory/har/commit/5cf936d29f50a437dfa5151595650221d2c88094))

## [1.33.0](https://github.com/os-factory/har/compare/v1.32.1...v1.33.0) (2026-11-25)

### Features

* stop writing @AGENTS.md into CLAUDE.md ([#518](https://github.com/os-factory/har/issues/518)) ([1ab8ba1](https://github.com/os-factory/har/commit/1ab8ba1d828f4d8bd263305f4f251423db5f8594))

## [1.32.1](https://github.com/os-factory/har/compare/v1.32.0...v1.32.1) (2026-11-25)

### Bug Fixes

* **control:** keep every HQ sync request under the portal's size limit ([#480](https://github.com/os-factory/har/issues/480)) ([1a39dd3](https://github.com/os-factory/har/commit/1a39dd3079326c898aac54227bf12b41764eeba0)), closes [#1](https://github.com/os-factory/har/issues/1)

## [1.32.0](https://github.com/os-factory/har/compare/v1.31.0...v1.32.0) (2026-11-24)

### Features

* **launch:** pin a Node that satisfies the harness engines; doctor reports mismatches ([#476](https://github.com/os-factory/har/issues/476)) ([b7d63af](https://github.com/os-factory/har/commit/b7d63af23f821ff6f95a5a5121258fb65f83e3d8))

## [1.31.0](https://github.com/os-factory/har/compare/v1.30.5...v1.31.0) (2026-11-23)

### Features

* **runtime:** bundle pm2 and run it directly instead of via npx ([#475](https://github.com/os-factory/har/issues/475)) ([6b68d55](https://github.com/os-factory/har/commit/6b68d55b547d133080b8dab6aa3699fa7f737410))

## [1.30.5](https://github.com/os-factory/har/compare/v1.30.4...v1.30.5) (2026-11-23)

### Bug Fixes

* **status:** make har env status cheap enough to poll ([#474](https://github.com/os-factory/har/issues/474)) ([46c1805](https://github.com/os-factory/har/commit/46c1805d9806d2bb59275ea82fc8c9fb2f805f6d))

## [1.30.4](https://github.com/os-factory/har/compare/v1.30.3...v1.30.4) (2026-11-23)

### Bug Fixes

* **ios:** report xcodebuild status, keep failure tail, skip test diagnostics ([#472](https://github.com/os-factory/har/issues/472)) ([f322c8b](https://github.com/os-factory/har/commit/f322c8b272c38d24465ae97a210619f03bf25e21)), closes [#368](https://github.com/os-factory/har/issues/368) [#359](https://github.com/os-factory/har/issues/359)

## [1.30.3](https://github.com/os-factory/har/compare/v1.30.2...v1.30.3) (2026-11-23)

### Bug Fixes

* **control:** read slot status once per sync and skip the usage check when nothing is sent ([#452](https://github.com/os-factory/har/issues/452)) ([fd0784d](https://github.com/os-factory/har/commit/fd0784d32266c6fd2f30f0ab2bd41d66e1b6b8ca))

## [1.30.2](https://github.com/os-factory/har/compare/v1.30.1...v1.30.2) (2026-11-23)

### Bug Fixes

* **deps:** migrate to zod 4.6.7 for GHSA-mrhx-c7xc-m3w5 ([#442](https://github.com/os-factory/har/issues/442)) ([e64f036](https://github.com/os-factory/har/commit/e64f0366a7d51a53b58b81e0062c40443816e379))

## [1.30.1](https://github.com/os-factory/har/compare/v1.30.0...v1.30.1) (2026-11-23)

### Bug Fixes

* **deps:** patch vulnerable runtime dependencies; enforce coverage and wider lint ([#413](https://github.com/os-factory/har/issues/413)) ([1f64da3](https://github.com/os-factory/har/commit/1f64da305fbe7258036094c82fdd08a317d19996))

## [1.30.0](https://github.com/os-factory/har/compare/v1.29.0...v1.30.0) (2026-11-20)

### Features

* **env:** personal worktree on/off setting; honour HARNESS_USE_WORKTREE ([#412](https://github.com/os-factory/har/issues/412)) ([17be831](https://github.com/os-factory/har/commit/17be8310aefd46fe829e965890e0334f3a60d295))

## [1.29.0](https://github.com/os-factory/har/compare/v1.28.0...v1.29.0) (2026-11-20)

### Features

* **telemetry:** choose a telemetry level, ask it at onboarding, show what HQ receives ([#411](https://github.com/os-factory/har/issues/411)) ([90384e6](https://github.com/os-factory/har/commit/90384e65b4e021c0bb9aad7c4c7ce32c9c80beb7))

## [1.28.0](https://github.com/os-factory/har/compare/v1.27.3...v1.28.0) (2026-11-17)

### Features

* **env:** bind or change the work unit of a running slot ([#407](https://github.com/os-factory/har/issues/407)) ([b599949](https://github.com/os-factory/har/commit/b599949b40ad20c896948997d00916516017464f))

## [1.27.3](https://github.com/os-factory/har/compare/v1.27.2...v1.27.3) (2026-11-15)

### Bug Fixes

* **telemetry:** install otel-hook 0.6.0 ([#406](https://github.com/os-factory/har/issues/406)) ([6ff7837](https://github.com/os-factory/har/commit/6ff7837bb1608654208293bf4af9385f65362e6e))

## [1.27.2](https://github.com/os-factory/har/compare/v1.27.1...v1.27.2) (2026-11-15)

### Bug Fixes

* **control:** never replace the default Mission Control from a CLI that targets another ([#404](https://github.com/os-factory/har/issues/404)) ([de3e3ba](https://github.com/os-factory/har/commit/de3e3bac4482220187ebc535a49c7194a782cb6b))
* **usage:** Cursor usage carries tokens and no cost until it is priced (FE-2058) ([#405](https://github.com/os-factory/har/issues/405)) ([eec49eb](https://github.com/os-factory/har/commit/eec49eb8fcf2e29d5e1fd011214ac5394a61d7b7))

## [1.27.1](https://github.com/os-factory/har/compare/v1.27.0...v1.27.1) (2026-11-15)

### Bug Fixes

* **control:** place a worktree session by the file it read when nothing else does (FE-2058) ([#403](https://github.com/os-factory/har/issues/403)) ([2c40de2](https://github.com/os-factory/har/commit/2c40de249c0bebc039adef0e0dc2878941d37eed))
* **telemetry:** install otel-hook 0.5.0 ([#402](https://github.com/os-factory/har/issues/402)) ([32a4247](https://github.com/os-factory/har/commit/32a4247263a9dc0361d71cc17ec889964a2ad8ba))

## [1.27.0](https://github.com/os-factory/har/compare/v1.26.0...v1.27.0) (2026-11-15)

### Features

* **usage:** usage invariants, check-usage, sync gate and usage-integrity line (FE-2058) ([#398](https://github.com/os-factory/har/issues/398)) ([122e2a9](https://github.com/os-factory/har/commit/122e2a920e72cdc28c1fe1f8174e3d2091cc24aa))

## [1.26.0](https://github.com/os-factory/har/compare/v1.25.2...v1.26.0) (2026-11-15)

### Features

* **control:** resolve a worktree's repository from otel-hook's repository id (FE-2058) ([#400](https://github.com/os-factory/har/issues/400)) ([41636e3](https://github.com/os-factory/har/commit/41636e3ab688643af3bac88e2e3a36dd9c6cac4c))

### Bug Fixes

* **control:** one request = one place = one repository (FE-2058) ([#399](https://github.com/os-factory/har/issues/399)) ([41d90a3](https://github.com/os-factory/har/commit/41d90a3988813f8029ef0757e2392867e200a8ea))

## [1.25.2](https://github.com/os-factory/har/compare/v1.25.1...v1.25.2) (2026-11-15)

### Bug Fixes

* **attribution:** attribute plain-worktree sessions reported by hashed workspace id (FE-2058) ([#396](https://github.com/os-factory/har/issues/396)) ([83a65ea](https://github.com/os-factory/har/commit/83a65eaacf283aba78ffbf54fb4881d1749c677b))

## [1.25.1](https://github.com/os-factory/har/compare/v1.25.0...v1.25.1) (2026-11-13)

### Bug Fixes

* **attribution:** claim slot evidence that arrives before its slot; keep registered repos in the sync selection ([#393](https://github.com/os-factory/har/issues/393)) ([06ebd31](https://github.com/os-factory/har/commit/06ebd31f5b8bbc1dcff1134712b35fd94a408ff2))
* **pricing:** price Claude Opus 5.5 with genai-prices 0.2.3 ([#395](https://github.com/os-factory/har/issues/395)) ([ae308ca](https://github.com/os-factory/har/commit/ae308caa82626e894eec86f9788d69cdc145bb72))

## [1.25.0](https://github.com/os-factory/har/compare/v1.24.0...v1.25.0) (2026-11-13)

### Features

* **sync:** ship Mission Control's attributed usage to the portal (FE-2058) ([#392](https://github.com/os-factory/har/issues/392)) ([8d21c66](https://github.com/os-factory/har/commit/8d21c6686a95e4aec0aaa7782245d1f3528c29ad))

## [1.24.0](https://github.com/os-factory/har/compare/v1.23.0...v1.24.0) (2026-11-13)

### Features

* **attribution:** share evidence-timeline attribution with the portal ([#387](https://github.com/os-factory/har/issues/387)) ([19e6a6c](https://github.com/os-factory/har/commit/19e6a6c73f301aed92b771bc0ced92f037bfaf8f))

### Bug Fixes

* **control:** bound and scope Mission Control / HQ sync ([#389](https://github.com/os-factory/har/issues/389)) ([2656d73](https://github.com/os-factory/har/commit/2656d73409007ff55a6acc680f8f6b57c2d51820))
* **control:** key commit bindings on tree and commit (FE-2066) ([#386](https://github.com/os-factory/har/issues/386)) ([efcec22](https://github.com/os-factory/har/commit/efcec22ca7a081b922cff6fdcb00959eff31e50f))
* **control:** sync recreates Mission Control on the CLI's image (FE-2067) ([#388](https://github.com/os-factory/har/issues/388)) ([c485727](https://github.com/os-factory/har/commit/c48572766dd38f07f7a7a7305ad753b1eff1d4f3))
* **sync:** unblock the release — stub Mission Control's repo list in [#389](https://github.com/os-factory/har/issues/389)'s HQ 503 test (FE-2058) ([#390](https://github.com/os-factory/har/issues/390)) ([56902f9](https://github.com/os-factory/har/commit/56902f91030cf32c98e2114e3a9baa0556f974dc))
* **telemetry:** install otel-hook 0.4.1 ([#385](https://github.com/os-factory/har/issues/385)) ([e0cbc15](https://github.com/os-factory/har/commit/e0cbc15c5913646e5739be990454eaf6692ec5ff))

## [1.23.0](https://github.com/os-factory/har/compare/v1.22.0...v1.23.0) (2026-11-13)

### Features

* **hq:** hold one org connection at a time (FE-2065) ([#384](https://github.com/os-factory/har/issues/384)) ([45e6a37](https://github.com/os-factory/har/commit/45e6a372c2b6af458234412fb4af98e5e55d9e41))

## [1.22.0](https://github.com/os-factory/har/compare/v1.21.0...v1.22.0) (2026-11-13)

### Features

* **telemetry:** attribute LLM usage to slots per request through an evidence timeline (ADR 0003) ([#382](https://github.com/os-factory/har/issues/382)) ([3b5cf24](https://github.com/os-factory/har/commit/3b5cf2408639105807b8581793d9a4e13a4885f7))

## [1.21.0](https://github.com/os-factory/har/compare/v1.20.0...v1.21.0) (2026-11-12)

### Features

* **telemetry:** Claude cost from Claude Code's native metrics, attributed via hook spans ([#379](https://github.com/os-factory/har/issues/379)) ([8a0273e](https://github.com/os-factory/har/commit/8a0273e06c7afa1c06f2609b4dcd4e9fefaedb86))

## [1.20.0](https://github.com/os-factory/har/compare/v1.19.1...v1.20.0) (2026-11-12)

### Features

* **sync:** harvest Claude usage by the session Mission Control attributed to a slot ([#378](https://github.com/os-factory/har/issues/378)) ([987415f](https://github.com/os-factory/har/commit/987415f13a38dbcd37cb2690fe71a10f0763c1c7))

## [1.19.1](https://github.com/os-factory/har/compare/v1.19.0...v1.19.1) (2026-11-12)

### Bug Fixes

* **sync:** don't abort on HAR session worktrees that only hold mirrored validations ([#377](https://github.com/os-factory/har/issues/377)) ([21ab00e](https://github.com/os-factory/har/commit/21ab00e6b14cf19203e3c26fda19bfa8e6056b7e))

## [1.19.0](https://github.com/os-factory/har/compare/v1.18.0...v1.19.0) (2026-11-12)

### Features

* stop scaffolding CLAUDE.md — AGENTS.md is read directly ([#375](https://github.com/os-factory/har/issues/375)) ([2ceeaec](https://github.com/os-factory/har/commit/2ceeaec8e9dcdcd556f47e3bfbe04b6f883271cd))

## [1.18.0](https://github.com/os-factory/har/compare/v1.17.0...v1.18.0) (2026-11-11)

### Features

* **hq:** send ingest to Kerno's portal-api instead of har-ui (FE-2043) ([#374](https://github.com/os-factory/har/issues/374)) ([b137acb](https://github.com/os-factory/har/commit/b137acb4e2c9ff9f75c3423871b5cbfb03858e36))

## [1.17.0](https://github.com/os-factory/har/compare/v1.16.2...v1.17.0) (2026-11-10)

### Features

* tell agents how to triage HAR slots when all are occupied ([#373](https://github.com/os-factory/har/issues/373)) ([26d0b27](https://github.com/os-factory/har/commit/26d0b2782a591e076915443682044f3e073fbbfa))

## [1.16.2](https://github.com/os-factory/har/compare/v1.16.1...v1.16.2) (2026-11-09)

### Bug Fixes

* **hq:** default portal URLs move to the Kerno portal's /har ([#371](https://github.com/os-factory/har/issues/371)) ([124500f](https://github.com/os-factory/har/commit/124500f6f3c3e3cc177d5a075616186952b7bdc6))

## [1.16.1](https://github.com/os-factory/har/compare/v1.16.0...v1.16.1) (2026-11-03)

### Bug Fixes

* require Playwright 1.64.1 for browser tests ([#370](https://github.com/os-factory/har/issues/370)) ([9ba11af](https://github.com/os-factory/har/commit/9ba11aff0a1ed954bef3f5edb3747ed9f482bb20))

## [1.16.0](https://github.com/os-factory/har/compare/v1.15.1...v1.16.0) (2026-10-07)

### Features

* add Cypress plugin ([#367](https://github.com/os-factory/har/issues/367)) ([ab60d60](https://github.com/os-factory/har/commit/ab60d60bb30a5cdd4695b0c380d975ad016e8a09))

## [1.15.1](https://github.com/os-factory/har/compare/v1.15.0...v1.15.1) (2026-09-28)

### Bug Fixes

* don't block a slot because another project uses the same agent id ([#366](https://github.com/os-factory/har/issues/366)) ([135bc13](https://github.com/os-factory/har/commit/135bc13eb4aaa28e4718b6ad17505e2f05c1b3d0))

## [1.15.0](https://github.com/os-factory/har/compare/v1.14.3...v1.15.0) (2026-09-26)

### Features

* warn in doctor about env.template variables launch never substitutes ([#362](https://github.com/os-factory/har/issues/362)) ([394719f](https://github.com/os-factory/har/commit/394719fbb63908f33e0f41da45ffeda11be19b38))

## [1.14.3](https://github.com/os-factory/har/compare/v1.14.2...v1.14.3) (2026-09-24)

### Bug Fixes

* probe IPv6 loopback when checking if a port is in use ([#363](https://github.com/os-factory/har/issues/363)) ([d1e7ee4](https://github.com/os-factory/har/commit/d1e7ee43698bb637860fdbc530d0c8f31af7c821))

## [1.14.2](https://github.com/os-factory/har/compare/v1.14.1...v1.14.2) (2026-09-14)

### Bug Fixes

* preserve live occupancy for externally-owned worktrees ([#360](https://github.com/os-factory/har/issues/360)) ([5b86ef2](https://github.com/os-factory/har/commit/5b86ef2a4885a2fbfa4d55345e9da7179488ee15))

## [1.14.1](https://github.com/os-factory/har/compare/v1.14.0...v1.14.1) (2026-09-07)

### Bug Fixes

* evaluate HARNESS_READINESS_CMD without pipefail ([#359](https://github.com/os-factory/har/issues/359)) ([eccc2fb](https://github.com/os-factory/har/commit/eccc2fb0c594331da0c731bca002d2ec586c46a3))

## [1.14.0](https://github.com/os-factory/har/compare/v1.13.0...v1.14.0) (2026-09-07)

### Features

* **control:** commands on every slot and work row, plus a work-unit Handoff ([#340](https://github.com/os-factory/har/issues/340)) ([#357](https://github.com/os-factory/har/issues/357)) ([115c13b](https://github.com/os-factory/har/commit/115c13bcc0f7a7536da705f3737be23a626664be))

## [1.13.0](https://github.com/os-factory/har/compare/v1.12.0...v1.13.0) (2026-09-07)

### Features

* **control:** copy-able next commands on the slot page and a Handoff block on live attempts ([#340](https://github.com/os-factory/har/issues/340)) ([#355](https://github.com/os-factory/har/issues/355)) ([91cf399](https://github.com/os-factory/har/commit/91cf399ffacbd65ad8d4d8ee90410de317994cf6))

## [1.12.0](https://github.com/os-factory/har/compare/v1.11.0...v1.12.0) (2026-09-03)

### Features

* **control:** History is the record — commits open the attempt that produced them; slots are live only ([#348](https://github.com/os-factory/har/issues/348)) ([#350](https://github.com/os-factory/har/issues/350)) ([9fd3875](https://github.com/os-factory/har/commit/9fd38754dddc64d1d651188dd0d0c32d24eaa46d))
* **control:** legible sessions, cost through attempts and the slot health cell ([#339](https://github.com/os-factory/har/issues/339)) ([#354](https://github.com/os-factory/har/issues/354)) ([da571ad](https://github.com/os-factory/har/commit/da571ad1df02d25b210a90f067d82078bc532f62))

### Bug Fixes

* **launch:** run HARNESS_DB_SEED_CMD per slot for file-backed databases ([#345](https://github.com/os-factory/har/issues/345)) ([#351](https://github.com/os-factory/har/issues/351)) ([7ba89da](https://github.com/os-factory/har/commit/7ba89da0bdd4df95d1424b36edc6f3ff31aad334))
* **work:** launch --work-id reopens a decided work unit instead of failing ([#352](https://github.com/os-factory/har/issues/352)) ([#353](https://github.com/os-factory/har/issues/353)) ([f8d9240](https://github.com/os-factory/har/commit/f8d924069a3034203d07ba4b68df828a006b4b16))

## [1.11.0](https://github.com/os-factory/har/compare/v1.10.1...v1.11.0) (2026-09-03)

### Features

* **control:** repo History graph with edges, branch lanes and a timeline list mode ([#338](https://github.com/os-factory/har/issues/338)) ([#349](https://github.com/os-factory/har/issues/349)) ([515fbab](https://github.com/os-factory/har/commit/515fbab07da36bcfd8dcccf63ef208a334fc3095))

## [1.10.1](https://github.com/os-factory/har/compare/v1.10.0...v1.10.1) (2026-09-03)

### Bug Fixes

* tell stale CLIs to upgrade instead of inventing missing launch.sh ([#347](https://github.com/os-factory/har/issues/347)) ([f983826](https://github.com/os-factory/har/commit/f98382673dbaa5993fc70b589f35895d8b58bba3))

## [1.10.0](https://github.com/os-factory/har/compare/v1.9.0...v1.10.0) (2026-09-03)

### Features

* **control:** one slot timeline for runs, snapshots, commits and sessions ([#338](https://github.com/os-factory/har/issues/338)) ([#346](https://github.com/os-factory/har/issues/346)) ([dca98c1](https://github.com/os-factory/har/commit/dca98c114cc6a943714c6ad5228f45693e841f0c))

## [1.9.0](https://github.com/os-factory/har/compare/v1.8.0...v1.9.0) (2026-09-02)

### Features

* **control:** reorganise Mission Control around Now, Work, Repositories and Cost ([#337](https://github.com/os-factory/har/issues/337)) ([#342](https://github.com/os-factory/har/issues/342)) ([b902381](https://github.com/os-factory/har/commit/b90238178fd9329d428fba2ac612704a77b06fbc))

## [1.8.0](https://github.com/os-factory/har/compare/v1.7.0...v1.8.0) (2026-09-02)

### Features

* **control:** strip Mission Control noise and fix review bugs ([#336](https://github.com/os-factory/har/issues/336)) ([#341](https://github.com/os-factory/har/issues/341)) ([d6a72e6](https://github.com/os-factory/har/commit/d6a72e64a4f0962ab6a7fe26e9490ad2e69c47f2))

## [1.7.0](https://github.com/os-factory/har/compare/v1.6.0...v1.7.0) (2026-09-01)

### Features

* **control:** show session history as a content-snapshot graph ([#332](https://github.com/os-factory/har/issues/332)) ([61249a0](https://github.com/os-factory/har/commit/61249a03eb8a32d173dd3544756e9c6a3c8c01f1))

## [1.6.0](https://github.com/os-factory/har/compare/v1.5.0...v1.6.0) (2026-09-01)

### Features

* represent externally-owned worktrees ([#333](https://github.com/os-factory/har/issues/333)) ([fc5029b](https://github.com/os-factory/har/commit/fc5029b8972276a6d1adf7cb63cfe9344a2be22f))

### Bug Fixes

* sync evidence written inside an external workspace ([#334](https://github.com/os-factory/har/issues/334)) ([7aa0a93](https://github.com/os-factory/har/commit/7aa0a93c299d3c035c7a77b9d02e1213e4b02cf1))
* **telemetry:** harvest prompt events from every transcript of a slot ([#308](https://github.com/os-factory/har/issues/308)) ([8754c72](https://github.com/os-factory/har/commit/8754c722f620dc7e8db27890371b54b31ea38e5c))

## [1.5.0](https://github.com/os-factory/har/compare/v1.4.0...v1.5.0) (2026-08-30)

### Features

* **control:** factory line board over the installed bundle ([#305](https://github.com/os-factory/har/issues/305)) ([#326](https://github.com/os-factory/har/issues/326)) ([0db74a1](https://github.com/os-factory/har/commit/0db74a11139584f22af8caf01417d5f0c2f88e47))

### Bug Fixes

* **telemetry:** bound the agent hooks so an unreachable collector cannot stall a turn ([#328](https://github.com/os-factory/har/issues/328)) ([#329](https://github.com/os-factory/har/issues/329)) ([98fa07b](https://github.com/os-factory/har/commit/98fa07b9ace8542cc9e6fa2eabb05d4fed03a39b))

## [1.4.0](https://github.com/os-factory/har/compare/v1.3.0...v1.4.0) (2026-08-30)

### Features

* **control:** scope slot identity to an occupancy, and gate it with a line ([#316](https://github.com/os-factory/har/issues/316)) ([#325](https://github.com/os-factory/har/issues/325)) ([0bea653](https://github.com/os-factory/har/commit/0bea6536afc3a2414ddde077883df6352ac697c5))
* skip re-verify on complete unless the tree changed ([#327](https://github.com/os-factory/har/issues/327)) ([200c189](https://github.com/os-factory/har/commit/200c189f7c8a203dfe74642e9d07575f93da7361))

## [1.3.0](https://github.com/os-factory/har/compare/v1.2.0...v1.3.0) (2026-08-30)

### Features

* har line — install factory lines as bundles that never widen verify ([#304](https://github.com/os-factory/har/issues/304), [#322](https://github.com/os-factory/har/issues/322)) ([#323](https://github.com/os-factory/har/issues/323)) ([0d2c6fd](https://github.com/os-factory/har/commit/0d2c6fd6b4f2379ecc64600bb7f32b182a18d7c1))

## [1.2.0](https://github.com/os-factory/har/compare/v1.1.0...v1.2.0) (2026-08-29)

### Features

* ship factory-line as a managed agent skill ([#319](https://github.com/os-factory/har/issues/319)) ([#320](https://github.com/os-factory/har/issues/320)) ([d29f4d2](https://github.com/os-factory/har/commit/d29f4d2452261a6ea9736825c24d9d4a2fb8a6e3))

## [1.1.0](https://github.com/os-factory/har/compare/v1.0.0...v1.1.0) (2026-08-29)

### Features

* stop generating lifecycle .sh shims ([#314](https://github.com/os-factory/har/issues/314)) ([#321](https://github.com/os-factory/har/issues/321)) ([215819a](https://github.com/os-factory/har/commit/215819a7801e0ef6d003aa4038f390163573d22f))

## [1.0.0](https://github.com/os-factory/har/compare/v0.64.3...v1.0.0) (2026-08-28)

### ⚠ BREAKING CHANGES

* .har/ becomes a configuration surface — the vendored runtime
moves into the package, harness.env becomes schema-validated config, and
.har/CLAUDE.agent.md is retired. See the migration guide.
* collapse the agent instruction surface onto AGENTS.md (#307)
* har plugin create — local plugins in .har/plugins/, retire add-stage --custom (#240) (#283)
* two-signal drift — user-edited vs upstream-updated (#237) (#280)
* profiles become capability manifests (#236) (#278)
* move the harness runtime into the package (#234) (#276)
* verification as data — one stage namespace with quick/full tiers (#231) (#274)
* harness.env becomes pure schema-validated config (#230) (#272)

### release

* HAR 1.0.0 — .har/ becomes a configuration surface ([76d502a](https://github.com/os-factory/har/commit/76d502a1532e58967fc5b0a957157280cc2d9ce0))

### Features

* close CLI/MCP parity gaps and deduplicate the launch guard ([#233](https://github.com/os-factory/har/issues/233)) ([#273](https://github.com/os-factory/har/issues/273)) ([83be53c](https://github.com/os-factory/har/commit/83be53c4fb94f09c9d4dce30cd00c50fadc933e2))
* collapse the agent instruction surface onto AGENTS.md ([#307](https://github.com/os-factory/har/issues/307)) ([ae1f961](https://github.com/os-factory/har/commit/ae1f961bbe66669a164e66d2fad52538ba436cbe))
* dogfood-migrate the repo's three harnesses to the 1.0 config surface ([#242](https://github.com/os-factory/har/issues/242)) ([#289](https://github.com/os-factory/har/issues/289)) ([a3bbaab](https://github.com/os-factory/har/commit/a3bbaab6388dc7fe87d3c50f8f229bd8d0c5a860))
* generate .har scripts as thin shims with pinned npx fallback ([#235](https://github.com/os-factory/har/issues/235)) ([#277](https://github.com/os-factory/har/issues/277)) ([d013907](https://github.com/os-factory/har/commit/d013907b1f36bb9acd1c1f7075bb5e6163459c55))
* har env doctor — harness contract validation ([#232](https://github.com/os-factory/har/issues/232)) ([#275](https://github.com/os-factory/har/issues/275)) ([ce240f2](https://github.com/os-factory/har/commit/ce240f2b5f55389495c2c58729cfb1912b25409b))
* har env eject — explicit runtime ownership for power users ([#239](https://github.com/os-factory/har/issues/239)) ([#282](https://github.com/os-factory/har/issues/282)) ([e8ed3df](https://github.com/os-factory/har/commit/e8ed3dff28d790025d74167ecd5a7dc71f69b07a))
* har plugin create — local plugins in .har/plugins/, retire add-stage --custom ([#240](https://github.com/os-factory/har/issues/240)) ([#283](https://github.com/os-factory/har/issues/283)) ([15575df](https://github.com/os-factory/har/commit/15575dfdd4446fd20c14806ba5d9141b2f627d08))
* harness.env becomes pure schema-validated config ([#230](https://github.com/os-factory/har/issues/230)) ([#272](https://github.com/os-factory/har/issues/272)) ([1652b52](https://github.com/os-factory/har/commit/1652b52c6635f6e8496a1e7776fa01aee5d5f6cb))
* lifecycle hooks — sanctioned user-owned extension points ([#238](https://github.com/os-factory/har/issues/238)) ([#281](https://github.com/os-factory/har/issues/281)) ([030e76b](https://github.com/os-factory/har/commit/030e76b88b13cc4a96984b0b061b7bb03746c03b))
* move the harness runtime into the package ([#234](https://github.com/os-factory/har/issues/234)) ([#276](https://github.com/os-factory/har/issues/276)) ([764f323](https://github.com/os-factory/har/commit/764f323e6e974b963dbe23831bedc1f5c75910f4))
* **plugins:** default add-plugin to skip CI workflows, add --with-ci opt-in ([#195](https://github.com/os-factory/har/issues/195)) (271) ([4af5b05](https://github.com/os-factory/har/commit/4af5b05a10101988c796e3b4d232208dac37b1e0))
* post-add-plugin adaptation prompt with clipboard offer ([#195](https://github.com/os-factory/har/issues/195)) ([#296](https://github.com/os-factory/har/issues/296)) ([c023da6](https://github.com/os-factory/har/commit/c023da6e20a3667ab3c2e125c0fd5cbdf7a5e619))
* profiles become capability manifests ([#236](https://github.com/os-factory/har/issues/236)) ([#278](https://github.com/os-factory/har/issues/278)) ([4855760](https://github.com/os-factory/har/commit/485576065525d06ea782bc84a91ea5c3a31a9c3e))
* two-signal drift — user-edited vs upstream-updated ([#237](https://github.com/os-factory/har/issues/237)) ([#280](https://github.com/os-factory/har/issues/280)) ([76e5bf6](https://github.com/os-factory/har/commit/76e5bf6f7abed88355c69dd057fd9788d7e6a394))
* verification as data — one stage namespace with quick/full tiers ([#231](https://github.com/os-factory/har/issues/231)) ([#274](https://github.com/os-factory/har/issues/274)) ([7698fe4](https://github.com/os-factory/har/commit/7698fe4a6faf589dc781c0353f71aca06319a9ef))
* versioned manifest migrations + maintain-driven MIGRATE prompt ([#241](https://github.com/os-factory/har/issues/241)) ([#287](https://github.com/os-factory/har/issues/287)) ([cb47790](https://github.com/os-factory/har/commit/cb477900c0975f20ea80f60d4840d2c4fbfc24c4))

### Bug Fixes

* 1.0 plugin stage templates + shim guard against pre-1.0 runtime loops ([#290](https://github.com/os-factory/har/issues/290), [#291](https://github.com/os-factory/har/issues/291)) ([#292](https://github.com/os-factory/har/issues/292)) ([6eb8eba](https://github.com/os-factory/har/commit/6eb8eba4ac4235ab064f782b742541f659b6043a))
* **ci:** honor the `!` breaking marker — semantic-release preset was dropping every breaking change ([#312](https://github.com/os-factory/har/issues/312)) ([a07bee5](https://github.com/os-factory/har/commit/a07bee5122474b6e74ed5b93b6f1c0e0edbdb4b3))
* close the 1.0 release-review gaps — attach.sh migration, CI runtime resolution, stale harness docs ([#300](https://github.com/os-factory/har/issues/300)) ([7569ad5](https://github.com/os-factory/har/commit/7569ad5fd5131c96cd890e878352a3f234a083ba))
* surface bugs — mcp launch trigger, status arg, cli setup-infra dead code, quick verify exit, teardown attempt outcome ([#228](https://github.com/os-factory/har/issues/228)) ([#266](https://github.com/os-factory/har/issues/266)) ([bb58597](https://github.com/os-factory/har/commit/bb58597715ddbfe02f1d9086bb68f6d02b02fc59))

## [0.64.3](https://github.com/os-factory/har/compare/v0.64.2...v0.64.3) (2026-08-27)


### Bug Fixes

* count a result record's cache reads once and stop summing it with nested usage ([#294](https://github.com/os-factory/har/issues/294)) ([64a3bcd](https://github.com/os-factory/har/commit/64a3bcdab9787240b4ab3a885d6e873fe15aa7d8))
* derive usage seen timestamps from the transcript, not the sync clock ([#295](https://github.com/os-factory/har/issues/295)) ([6dd180c](https://github.com/os-factory/har/commit/6dd180c8ca80a60df53cdf3ef24404c517e4a6bc))

## [0.64.2](https://github.com/os-factory/har/compare/v0.64.1...v0.64.2) (2026-08-26)


### Bug Fixes

* **control:** hex-encode OTLP trace ids and keep a session on one agent id ([#285](https://github.com/os-factory/har/issues/285)) ([5fc801e](https://github.com/os-factory/har/commit/5fc801e5ae1621494d592057c2d21f54651f300e))
* **control:** stop dropping persisted telemetry silently and page the egress collections ([#284](https://github.com/os-factory/har/issues/284)) ([34c7d8f](https://github.com/os-factory/har/commit/34c7d8f1e54e41c7a5efa6a4bd3859fd62c67873))
* let a corrected harvest lower the usage totals it already reported ([#286](https://github.com/os-factory/har/issues/286)) ([030c7a4](https://github.com/os-factory/har/commit/030c7a4db549d466f890329bb8648d73a45a864c))

## [0.64.1](https://github.com/os-factory/har/compare/v0.64.0...v0.64.1) (2026-08-24)


### Bug Fixes

* bill a repeated Claude message id once and count every slot transcript ([#279](https://github.com/os-factory/har/issues/279)) ([bf378e3](https://github.com/os-factory/har/commit/bf378e3c7545b73b98b9851ede0b285e95df4c6b))

# [0.64.0](https://github.com/os-factory/har/compare/v0.63.0...v0.64.0) (2026-08-21)


### Features

* assign leftover repos to workspaces after hq connect ([#264](https://github.com/os-factory/har/issues/264)) ([5bc2c72](https://github.com/os-factory/har/commit/5bc2c72225e0964a0e20f4b3e68d61904d9c93f6))

# [0.63.0](https://github.com/os-factory/har/compare/v0.62.2...v0.63.0) (2026-08-21)


### Bug Fixes

* docker is required and onboarding should warn the user about it ([#259](https://github.com/os-factory/har/issues/259)) ([7e0efd2](https://github.com/os-factory/har/commit/7e0efd215c8c99d180886237ec8948f97eb2a8d6))


### Features

* named portal targets via har hq connect ([#262](https://github.com/os-factory/har/issues/262)) ([9d6479d](https://github.com/os-factory/har/commit/9d6479deaf0084c46ce00c026e4916a9bcd0c15d))

## [0.62.2](https://github.com/os-factory/har/compare/v0.62.1...v0.62.2) (2026-08-20)


### Bug Fixes

* **ios:** generate the Xcode project at launch and detect the real target ([#251](https://github.com/os-factory/har/issues/251)) ([8e8efd8](https://github.com/os-factory/har/commit/8e8efd899377337dc08a97c18027c9b5c1e4e9df))

## [0.62.1](https://github.com/os-factory/har/compare/v0.62.0...v0.62.1) (2026-08-20)


### Bug Fixes

* **control:** point login at app.harhq.com ([#250](https://github.com/os-factory/har/issues/250)) ([fcacc98](https://github.com/os-factory/har/commit/fcacc9869a9319db80c261ca7e4a1c2437eb33dd))

# [0.62.0](https://github.com/os-factory/har/compare/v0.61.3...v0.62.0) (2026-08-20)


### Bug Fixes

* honor requires-python and uv when provisioning Python venv ([#244](https://github.com/os-factory/har/issues/244)) ([e0d39ec](https://github.com/os-factory/har/commit/e0d39ecc287d3008f3b1e19f2990bfbc9d3c65f6))


### Features

* **control:** send the CLI version on portal sync ([#249](https://github.com/os-factory/har/issues/249)) ([92e1700](https://github.com/os-factory/har/commit/92e1700d5f40f4ddd10550f09f1efd495acac12c))

## [0.61.3](https://github.com/os-factory/har/compare/v0.61.2...v0.61.3) (2026-08-19)


### Bug Fixes

* stop har env verify from dumping duplicate JSON ([#247](https://github.com/os-factory/har/issues/247)) ([df92e12](https://github.com/os-factory/har/commit/df92e12dbb4a3944f4ce4fdf8783d2eb2c42147b))

## [0.61.2](https://github.com/os-factory/har/compare/v0.61.1...v0.61.2) (2026-08-19)


### Bug Fixes

* parse agent env in ecosystem template without dotenv ([#245](https://github.com/os-factory/har/issues/245)) ([5eba73b](https://github.com/os-factory/har/commit/5eba73bd2f68a60ca71745da2c37402c3ae88bb0))

## [0.61.1](https://github.com/os-factory/har/compare/v0.61.0...v0.61.1) (2026-08-19)


### Bug Fixes

* load persisted infra ports after setup-infra.sh ([#246](https://github.com/os-factory/har/issues/246)) ([db6e192](https://github.com/os-factory/har/commit/db6e192c226781a8554bd4648f71359f6d50f9ff))

# [0.61.0](https://github.com/os-factory/har/compare/v0.60.1...v0.61.0) (2026-08-18)


### Bug Fixes

* drop vulnerable tmp transitive via inquirer 12 ([#224](https://github.com/os-factory/har/issues/224)) ([bb93aad](https://github.com/os-factory/har/commit/bb93aad0b5b50286056dd9ccce05257d074933cf))


### Features

* **control:** forward the trajectory ledger to a hosted portal ([#223](https://github.com/os-factory/har/issues/223)) ([ce657e5](https://github.com/os-factory/har/commit/ce657e50a55d94e7eb5d6d8d6808f360569b692c))

## [0.60.1](https://github.com/os-factory/har/compare/v0.60.0...v0.60.1) (2026-08-17)


### Bug Fixes

* drop unused harness generatorVersion ([#222](https://github.com/os-factory/har/issues/222)) ([a91a8ab](https://github.com/os-factory/har/commit/a91a8ab256da2219cd8256cb59f6e133bb796f49))

# [0.60.0](https://github.com/os-factory/har/compare/v0.59.0...v0.60.0) (2026-08-16)


### Features

* **control:** replayable trajectory ledger and split-pane viewer ([#220](https://github.com/os-factory/har/issues/220)) ([6534411](https://github.com/os-factory/har/commit/6534411ba48792bd4d37ac421425302ac4f6bcc6))

# [0.59.0](https://github.com/os-factory/har/compare/v0.58.0...v0.59.0) (2026-08-16)


### Features

* **control:** allow per-repo portal opt-out on register ([#219](https://github.com/os-factory/har/issues/219)) ([599df36](https://github.com/os-factory/har/commit/599df36c8858a7d0534b1dcfb60dc8b427698ad7))

# [0.58.0](https://github.com/os-factory/har/compare/v0.57.0...v0.58.0) (2026-08-16)


### Features

* har env cleanup — discover and teardown stale session worktrees ([#216](https://github.com/os-factory/har/issues/216)) ([b2a2c99](https://github.com/os-factory/har/commit/b2a2c99ca2d612b450af57133c63125ec34f19ac))
* related links on work units ([#217](https://github.com/os-factory/har/issues/217)) ([#218](https://github.com/os-factory/har/issues/218)) ([e80c765](https://github.com/os-factory/har/commit/e80c765a84f06d7fcb9500c94afaccc99aa02c4a))

# [0.57.0](https://github.com/os-factory/har/compare/v0.56.1...v0.57.0) (2026-08-16)


### Features

* plugin-first discovery, ledger, and profile bundles ([#211](https://github.com/os-factory/har/issues/211)) ([bb24a16](https://github.com/os-factory/har/commit/bb24a168f0c482feef01c0b5bd50118cd89118b5))

## [0.56.1](https://github.com/os-factory/har/compare/v0.56.0...v0.56.1) (2026-08-15)


### Bug Fixes

* **telemetry:** pin otel-hook 0.2.0 ([#210](https://github.com/os-factory/har/issues/210)) ([28f5334](https://github.com/os-factory/har/commit/28f5334d4bde37fc9d737c11dfe5c50c40a6527e))

# [0.56.0](https://github.com/os-factory/har/compare/v0.55.0...v0.56.0) (2026-08-14)


### Features

* **control:** add replayable agent trajectories ([#207](https://github.com/os-factory/har/issues/207)) ([ff1afce](https://github.com/os-factory/har/commit/ff1afce72bbfcc752f2c59065f5674691cba2eb9))

# [0.55.0](https://github.com/os-factory/har/compare/v0.54.1...v0.55.0) (2026-08-14)


### Features

* warn when untracked files will be missing from session worktrees ([#206](https://github.com/os-factory/har/issues/206)) ([398e545](https://github.com/os-factory/har/commit/398e5457aeec7cb9940b233c9a0645fbfe0c80d1))

## [0.54.1](https://github.com/os-factory/har/compare/v0.54.0...v0.54.1) (2026-08-13)


### Bug Fixes

* **harness:** tell Mission Control when a slot changes ([#200](https://github.com/os-factory/har/issues/200)) ([63155b1](https://github.com/os-factory/har/commit/63155b11ba548239f05fcc683c7fc1b55439ab30))
* **ios:** distinguish an unusable simctl from a missing iOS runtime ([#201](https://github.com/os-factory/har/issues/201)) ([bd47263](https://github.com/os-factory/har/commit/bd472630500f02dd07d6a9b48d211be91f56e2dd))

# [0.54.0](https://github.com/os-factory/har/compare/v0.53.0...v0.54.0) (2026-08-12)


### Features

* add Semgrep plugin ([#188](https://github.com/os-factory/har/issues/188)) ([3c146ca](https://github.com/os-factory/har/commit/3c146ca825d13ad32221551cbfbed61236809b5c))

# [0.53.0](https://github.com/os-factory/har/compare/v0.52.0...v0.53.0) (2026-08-12)


### Features

* add Trivy plugin ([#187](https://github.com/os-factory/har/issues/187)) ([931b7ea](https://github.com/os-factory/har/commit/931b7ea2ba103201fb89dd8182803e769df5174b))

# [0.52.0](https://github.com/os-factory/har/compare/v0.51.0...v0.52.0) (2026-08-12)


### Features

* add Gitleaks plugin ([#186](https://github.com/os-factory/har/issues/186)) ([c7c6800](https://github.com/os-factory/har/commit/c7c680004f3918273fb15990891ad605b2fa0b7f))

# [0.51.0](https://github.com/os-factory/har/compare/v0.50.1...v0.51.0) (2026-08-12)


### Features

* add Kerno plugin ([#183](https://github.com/os-factory/har/issues/183)) ([f41072e](https://github.com/os-factory/har/commit/f41072e009699cec76c77a07ce4dd67b318d779b))

## [0.50.1](https://github.com/os-factory/har/compare/v0.50.0...v0.50.1) (2026-08-12)


### Bug Fixes

* **control:** keep the portal repo id until a wipe resend lands ([#182](https://github.com/os-factory/har/issues/182)) ([c219ede](https://github.com/os-factory/har/commit/c219edea152750fb176834ecf217899f4c6a4d68))


### Features

* **docs:** add Enterprise page, move demo video into hero lightbox ([#184](https://github.com/os-factory/har/issues/184)) ([adcf25e](https://github.com/os-factory/har/commit/adcf25ecdc1144e29e89149a843b208c6f78b57e))

# [0.50.0](https://github.com/os-factory/har/compare/v0.49.2...v0.50.0) (2026-08-11)


### Features

* **harness:** support bun, pnpm, and yarn for node provisioning ([#174](https://github.com/os-factory/har/issues/174)) ([787f87d](https://github.com/os-factory/har/commit/787f87de9df1d5bdddcc758b0eded6306c126219))

## [0.49.2](https://github.com/os-factory/har/compare/v0.49.1...v0.49.2) (2026-08-11)


### Bug Fixes

* **telemetry:** quote generated env values so spaced repo paths stay source-safe ([#177](https://github.com/os-factory/har/issues/177)) ([631687b](https://github.com/os-factory/har/commit/631687b137ea293fbcf6cd0782a3baf17f08fe9d))

## [0.49.1](https://github.com/os-factory/har/compare/v0.49.0...v0.49.1) (2026-08-11)


### Bug Fixes

* **harness:** quote agent env values in the dogfooded harnesses ([#179](https://github.com/os-factory/har/issues/179)) ([30abefd](https://github.com/os-factory/har/commit/30abefdf2fb11fea7a1da601354ca71652329d84))
* **ios:** keep code signing on the verify test step ([#178](https://github.com/os-factory/har/issues/178)) ([8177284](https://github.com/os-factory/har/commit/81772840ac5615b9015d360d17481dde887a7dad))

# [0.49.0](https://github.com/os-factory/har/compare/v0.48.0...v0.49.0) (2026-08-10)


### Features

* **ios:** give every agent slot its own simulator ([#168](https://github.com/os-factory/har/issues/168)) ([7d319b6](https://github.com/os-factory/har/commit/7d319b60363c046fb13c336c4f8845b55ca39d92))

# [0.48.0](https://github.com/os-factory/har/compare/v0.47.0...v0.48.0) (2026-08-10)


### Features

* **control:** default the login portal instead of erroring ([#164](https://github.com/os-factory/har/issues/164)) ([b328b17](https://github.com/os-factory/har/commit/b328b17166a2d6e22b8d9438fd402789be4f09fe))

# [0.47.0](https://github.com/os-factory/har/compare/v0.46.2...v0.47.0) (2026-08-06)


### Features

* make onboarding skill installation opt-in ([#157](https://github.com/os-factory/har/issues/157)) ([c738f9c](https://github.com/os-factory/har/commit/c738f9c1625549ff05e06d69b9eb16827f0a18e4))

## [0.46.2](https://github.com/os-factory/har/compare/v0.46.1...v0.46.2) (2026-08-05)


### Bug Fixes

* **docs:** polish the mobile header, menu, and search ([#158](https://github.com/os-factory/har/issues/158)) ([0dc5396](https://github.com/os-factory/har/commit/0dc53967453654e0b036e47ec81d3e11961bd214))
* **schemas:** add temporary Cursor model pricing overlay ([#159](https://github.com/os-factory/har/issues/159)) ([2d7444b](https://github.com/os-factory/har/commit/2d7444bc60203fe911a53d2eafe9e866910f7c8e))

## [0.46.1](https://github.com/os-factory/har/compare/v0.46.0...v0.46.1) (2026-08-05)


### Bug Fixes

* preserve AGENTS.md project content on maintain --finalize ([#156](https://github.com/os-factory/har/issues/156)) ([872f2ac](https://github.com/os-factory/har/commit/872f2ac075ba927f2a7b04750a5c2b1426621fad))

# [0.46.0](https://github.com/os-factory/har/compare/v0.45.0...v0.46.0) (2026-08-05)


### Features

* attribute runs and validations to the syncing member ([#151](https://github.com/os-factory/har/issues/151)) ([a0691d2](https://github.com/os-factory/har/commit/a0691d2c89f66471075754b9f80eb68fbdea2e47))

# [0.45.0](https://github.com/os-factory/har/compare/v0.44.0...v0.45.0) (2026-08-05)


### Features

* remove built-in --auto LLM adaptation (bring your own coding agent) ([#150](https://github.com/os-factory/har/issues/150)) ([87fdaaf](https://github.com/os-factory/har/commit/87fdaafe9c73139b31254fb675b9cfa57e925dae))
* streamline work unit binding guidance ([#140](https://github.com/os-factory/har/issues/140), [#148](https://github.com/os-factory/har/issues/148)) ([#152](https://github.com/os-factory/har/issues/152)) ([a3cadc5](https://github.com/os-factory/har/commit/a3cadc531ccaade5ef2551031aa6751403fb055d))

# [0.44.0](https://github.com/os-factory/har/compare/v0.43.2...v0.44.0) (2026-08-05)


### Bug Fixes

* **docs:** hardcode PostHog public token for Pages builds ([#145](https://github.com/os-factory/har/issues/145)) ([e78cfb2](https://github.com/os-factory/har/commit/e78cfb21cf840bdb6568e347a26ad80a7ed63a49))


### Features

* make AGENTS.md the canonical agent instruction file ([#147](https://github.com/os-factory/har/issues/147)) ([334ec8e](https://github.com/os-factory/har/commit/334ec8e56927091d0988a79d9554de2db81561fe))

## [0.43.2](https://github.com/os-factory/har/compare/v0.43.1...v0.43.2) (2026-08-04)


### Bug Fixes

* send git remote in control sync payload ([#143](https://github.com/os-factory/har/issues/143)) ([c4efe77](https://github.com/os-factory/har/commit/c4efe773e179ae9ff735e0b439fb2e9e1311f753))

## [0.43.1](https://github.com/os-factory/har/compare/v0.43.0...v0.43.1) (2026-08-04)


### Bug Fixes

* **control:** attribute agent work done in the main checkout ([#142](https://github.com/os-factory/har/issues/142)) ([1eb8ffe](https://github.com/os-factory/har/commit/1eb8ffe0c1e9023de216154c36a1def2952bede6))


### Features

* **docs:** add PostHog analytics via wizard ([#141](https://github.com/os-factory/har/issues/141)) ([3fb27db](https://github.com/os-factory/har/commit/3fb27db98684b8e3a22c61d2c80d817c90dfe015))

# [0.43.0](https://github.com/os-factory/har/compare/v0.42.0...v0.43.0) (2026-08-03)


### Bug Fixes

* **control:** enrich factory work unit detail beyond evidence timeline ([#139](https://github.com/os-factory/har/issues/139)) ([6c510a5](https://github.com/os-factory/har/commit/6c510a5133d9ddcfad8b1825d40603c7e82b363e))


### Features

* **control:** paginate and search Usage sessions with DataTable ([#138](https://github.com/os-factory/har/issues/138)) ([2cd297d](https://github.com/os-factory/har/commit/2cd297d6dafee2012d9018cf595d57c05e2b7c61))
* default session handoff to complete + open a PR ([#135](https://github.com/os-factory/har/issues/135)) ([dff3e11](https://github.com/os-factory/har/commit/dff3e11815bfdfdef46b7868f4ec9e06848da517))

# [0.42.0](https://github.com/os-factory/har/compare/v0.41.0...v0.42.0) (2026-08-03)


### Features

* simplify HAR docs and fix documentation duplications [#121](https://github.com/os-factory/har/issues/121) drift ([#131](https://github.com/os-factory/har/issues/131)) ([a781d4d](https://github.com/os-factory/har/commit/a781d4d59a652e3f38a8320d41351333271e8e27))

# [0.41.0](https://github.com/os-factory/har/compare/v0.40.0...v0.41.0) (2026-08-03)


### Features

* **control:** batch + incrementally sync runs so large histories don't fail ([#129](https://github.com/os-factory/har/issues/129)) ([0f79155](https://github.com/os-factory/har/commit/0f79155c0c90a85b375eb5cd2e5e77e98a9f7d66))

# [0.40.0](https://github.com/os-factory/har/compare/v0.39.0...v0.40.0) (2026-08-03)


### Bug Fixes

* **telemetry:** prevent cross-slot harvest and unsafe OTEL attribution ([#84](https://github.com/os-factory/har/issues/84)) ([#126](https://github.com/os-factory/har/issues/126)) ([c282045](https://github.com/os-factory/har/commit/c282045877c2b7b984e93690b3bd92ff3f97f8a6))


### Features

* **control:** refresh expired portal ingest token on 401 instead of failing sync ([#128](https://github.com/os-factory/har/issues/128)) ([b5af037](https://github.com/os-factory/har/commit/b5af0376e09a4d3167d7162370d8be50ffaa555f))

# [0.39.0](https://github.com/os-factory/har/compare/v0.38.1...v0.39.0) (2026-08-03)


### Features

* **control:** auto-sync to portal on activity edges; retire the watch timer ([#125](https://github.com/os-factory/har/issues/125)) ([de2f32e](https://github.com/os-factory/har/commit/de2f32e4ac6d887791f25f0e69f40785c3d110e6))

## [0.38.1](https://github.com/os-factory/har/compare/v0.38.0...v0.38.1) (2026-08-03)


### Bug Fixes

* **telemetry:** stop parent cwd sessions matching child worktree slots ([#124](https://github.com/os-factory/har/issues/124)) ([2d6d069](https://github.com/os-factory/har/commit/2d6d06995e9de1c4881fca1c49bab5075b3b3418))

# [0.38.0](https://github.com/os-factory/har/compare/v0.37.0...v0.38.0) (2026-08-03)


### Features

* **control:** detect repos from the registry only and auto-register on any command ([#122](https://github.com/os-factory/har/issues/122)) ([1d040fd](https://github.com/os-factory/har/commit/1d040fd9b9baa9c9746f4b4558c150a33afaa8aa))
* **onboard:** ask how many agents to run in parallel ([#123](https://github.com/os-factory/har/issues/123)) ([0ff1783](https://github.com/os-factory/har/commit/0ff17830c6e4ae8d2f0cb09bb72d64b9c86d694d))
* remove launch --replace; require teardown then launch ([#121](https://github.com/os-factory/har/issues/121)) ([0410b16](https://github.com/os-factory/har/commit/0410b162bafba013f8537e8a45f78b2ef951c6df))

## [0.37.0](https://github.com/os-factory/har/compare/v0.36.2...v0.37.0) (2026-08-03)


### Features

* **harness:** improve invalid slot errors and raise max slots to 5 ([#119](https://github.com/os-factory/har/issues/119)) ([02455de](https://github.com/os-factory/har/commit/02455deda8eb9bf643bdad335f6175fba98831c8))

## [0.36.2](https://github.com/os-factory/har/compare/v0.36.1...v0.36.2) (2026-08-02)


### Bug Fixes

* **telemetry:** register repos, parse otel-hook prompts, improve slot attribution ([#117](https://github.com/os-factory/har/issues/117)) ([0a738d8](https://github.com/os-factory/har/commit/0a738d8da5f6269fe08fbe8f1ab66192ffdf5242))

## [0.36.1](https://github.com/os-factory/har/compare/v0.36.0...v0.36.1) (2026-08-01)


### Bug Fixes

* **docs:** align hero pipeline durations and sharpness ([#112](https://github.com/os-factory/har/issues/112)) ([7e58962](https://github.com/os-factory/har/commit/7e58962b072c7f516a49f592a0b27c9a79ea367b))

# [0.36.0](https://github.com/os-factory/har/compare/v0.35.0...v0.36.0) (2026-08-01)


### Features

* **docs:** ReactFlow verification pipeline on landing hero ([#111](https://github.com/os-factory/har/issues/111)) ([2b1dd10](https://github.com/os-factory/har/commit/2b1dd10d6bc5c45988d3cb4dc0a51f6e3b13b925))

# [0.35.0](https://github.com/os-factory/har/compare/v0.34.0...v0.35.0) (2026-08-01)


### Bug Fixes

* **docs:** polish teams section form and blueprint grid ([#110](https://github.com/os-factory/har/issues/110)) ([5d8b35c](https://github.com/os-factory/har/commit/5d8b35c75524d798b1217ca8bc8355cee2234d17))


### Features

* **maintain:** detect drift for installed verification plugins ([#108](https://github.com/os-factory/har/issues/108)) ([fdfea2b](https://github.com/os-factory/har/commit/fdfea2b17b2b0501b0c836d29082ef6ea0689003))
* **plugin:** document HAR harness contract in playwright plugin config  ([#107](https://github.com/os-factory/har/issues/107)) ([b1320ce](https://github.com/os-factory/har/commit/b1320ce49eef2e1837b20658e9a4fa13fa49bae4))

# [0.34.0](https://github.com/os-factory/har/compare/v0.33.1...v0.34.0) (2026-08-01)


### Features

* **docs:** add enterprise team CTA with Web3Forms registration ([#106](https://github.com/os-factory/har/issues/106)) ([58dfd4f](https://github.com/os-factory/har/commit/58dfd4fc634b9e2b7d50ab6d1410731263d89bc8))

## [0.33.1](https://github.com/os-factory/har/compare/v0.33.0...v0.33.1) (2026-07-31)


### Bug Fixes

* **control:** sync to local Mission Control when portal is configured ([#105](https://github.com/os-factory/har/issues/105)) ([f9bf43b](https://github.com/os-factory/har/commit/f9bf43b6459d8030c11f249e6e718c654b9a451d))

# [0.33.0](https://github.com/os-factory/har/compare/v0.32.3...v0.33.0) (2026-07-31)


### Features

* add interactive har onboard first-run wizard ([#103](https://github.com/os-factory/har/issues/103)) ([3c7d0b7](https://github.com/os-factory/har/commit/3c7d0b70b93bb47fe8849c45fba87d2628011030))

## [0.32.3](https://github.com/os-factory/har/compare/v0.32.2...v0.32.3) (2026-07-30)


### Bug Fixes

* **control:** attribute IDE OTEL by workspace, not last launch ([#102](https://github.com/os-factory/har/issues/102)) ([31cf6c3](https://github.com/os-factory/har/commit/31cf6c31571f0ceccb2fea73a0cca581d476622d))

## [0.32.2](https://github.com/os-factory/har/compare/v0.32.1...v0.32.2) (2026-07-30)


### Bug Fixes

* **telemetry:** stop writing unknown _comment into otel-hook config ([#101](https://github.com/os-factory/har/issues/101)) ([0ebfd2d](https://github.com/os-factory/har/commit/0ebfd2de946366d22c40f82cf72ef35c5a1dcf89))

## [0.32.1](https://github.com/os-factory/har/compare/v0.32.0...v0.32.1) (2026-07-30)


### Bug Fixes

* **harness:** point stage SCRIPT_DIR at .har/ for slot registry ([#100](https://github.com/os-factory/har/issues/100)) ([3cbe8ce](https://github.com/os-factory/har/commit/3cbe8ce88d57f21be3e4ac725f6aa3f032ea24f2))

# [0.32.0](https://github.com/os-factory/har/compare/v0.31.1...v0.32.0) (2026-07-30)


### Features

* **control:** carry session-usage userEmail and verify coverage through portal sync ([#99](https://github.com/os-factory/har/issues/99)) ([83d0828](https://github.com/os-factory/har/commit/83d0828c8ff595d8f61e9b1c8905a818c9bd925e))

## [0.31.1](https://github.com/os-factory/har/compare/v0.31.0...v0.31.1) (2026-07-29)


### Bug Fixes

* **control:** normalize HAR token buckets for genai-prices ([#98](https://github.com/os-factory/har/issues/98)) ([970d45b](https://github.com/os-factory/har/commit/970d45ba1e1e9ffbd2cc19e2b9bda310e0c01c71))
* **telemetry:** fully retire legacy Python otel-hook registrations ([#97](https://github.com/os-factory/har/issues/97)) ([4167ca6](https://github.com/os-factory/har/commit/4167ca6b9c991f931623962cb99840133219f5cc))

# [0.31.0](https://github.com/os-factory/har/compare/v0.30.0...v0.31.0) (2026-07-29)


### Features

* **control:** estimate and persist LLM costs via genai-prices ([#96](https://github.com/os-factory/har/issues/96)) ([3d32181](https://github.com/os-factory/har/commit/3d3218103339a444afbfb0de86ee9741ae15158c))

# [0.30.0](https://github.com/os-factory/har/compare/v0.29.0...v0.30.0) (2026-07-29)


### Features

* **control:** richer session events table and model-aware usage ([#95](https://github.com/os-factory/har/issues/95)) ([09a809e](https://github.com/os-factory/har/commit/09a809eb8ece906907bfe7f84e3ed6ef95995852))
* **telemetry:** replace Python hooks with TypeScript package ([#92](https://github.com/os-factory/har/issues/92)) ([c1a403e](https://github.com/os-factory/har/commit/c1a403ed6fd0f5b5a2571d95bfb6e5b56c189e8f))

# [0.29.0](https://github.com/os-factory/har/compare/v0.28.0...v0.29.0) (2026-07-29)


### Features

* **control:** bulk-select and delete session worktrees in Operations ([#94](https://github.com/os-factory/har/issues/94)) ([846e486](https://github.com/os-factory/har/commit/846e486b60156d4845ae8c0dd675b3dcdc311d9d))

# [0.28.0](https://github.com/os-factory/har/compare/v0.27.0...v0.28.0) (2026-07-29)


### Features

* **control:** Mission Control factory reset to clear dashboard data ([#93](https://github.com/os-factory/har/issues/93)) ([47cabc1](https://github.com/os-factory/har/commit/47cabc1cc5c0be0502489d7671fd5de01516d038))

# [0.27.0](https://github.com/os-factory/har/compare/v0.26.0...v0.27.0) (2026-07-29)


### Features

* **control:** har control sync incremental portal push via a per-(repo, portal) watermark ([#91](https://github.com/os-factory/har/issues/91)) ([a8e01a1](https://github.com/os-factory/har/commit/a8e01a1b0611365061cb11a3f261cfae252be097))

# [0.26.0](https://github.com/os-factory/har/compare/v0.25.0...v0.26.0) (2026-07-29)


### Features

* **control:** har control sync interactive multi-repo selection with persisted choice ([#88](https://github.com/os-factory/har/issues/88)) ([dac1437](https://github.com/os-factory/har/commit/dac1437b0450e101e32c884590a69dc710294b15))
* rename stage-templates to plugins ([#89](https://github.com/os-factory/har/issues/89)) ([79f5eea](https://github.com/os-factory/har/commit/79f5eea90d4cc0661c60634d77de96496336522d))
* **telemetry:** enable full telemetry including prompts by default ([#90](https://github.com/os-factory/har/issues/90)) ([44b10da](https://github.com/os-factory/har/commit/44b10da613c1dc6ce6c9e94794455a2b4c8db366))

# [0.25.0](https://github.com/os-factory/har/compare/v0.24.0...v0.25.0) (2026-07-29)


### Features

* **control:** forward persisted usage from Mission Control on portal sync ([#87](https://github.com/os-factory/har/issues/87)) ([c3f2c1e](https://github.com/os-factory/har/commit/c3f2c1e9c6659a10f1d755958ad33daec655b92d))

# [0.24.0](https://github.com/os-factory/har/compare/v0.23.0...v0.24.0) (2026-07-27)


### Features

* **cli:** clipboard copy for adaptation prompts ([#85](https://github.com/os-factory/har/issues/85)) ([266ce9f](https://github.com/os-factory/har/commit/266ce9f9b73890b7f10d4b8c312926a8b8108d07))

# [0.23.0](https://github.com/os-factory/har/compare/v0.22.0...v0.23.0) (2026-07-24)


### Features

* **control:** forward full sync payload to a har-portal instance ([#83](https://github.com/os-factory/har/issues/83)) ([0865db3](https://github.com/os-factory/har/commit/0865db3ae1e55791513b439c647ffd24542e1be1))

# [0.22.0](https://github.com/os-factory/har/compare/v0.21.0...v0.22.0) (2026-07-24)


### Features

* authenticate har CLI/control push to a har-portal instance ([#82](https://github.com/os-factory/har/issues/82)) ([57deba2](https://github.com/os-factory/har/commit/57deba2530217bb5c7acd56aab8a2303bc864606))

# [0.21.0](https://github.com/os-factory/har/compare/v0.20.0...v0.21.0) (2026-07-24)


### Features

* add durable work identity and Factory control plane ([#80](https://github.com/os-factory/har/issues/80)) ([3a1d961](https://github.com/os-factory/har/commit/3a1d961aa9546e9abbedb0c898fb006a70d2c482))

# [0.20.0](https://github.com/os-factory/har/compare/v0.19.0...v0.20.0) (2026-07-23)


### Features

* **cli:** add onboarding preferences and commit gate setup ([#79](https://github.com/os-factory/har/issues/79)) ([196bb6b](https://github.com/os-factory/har/commit/196bb6b7f09c369ac5438d32b1feedc2ba329fd1))

# [0.19.0](https://github.com/os-factory/har/compare/v0.18.1...v0.19.0) (2026-07-23)


### Features

* **cli:** clarify launch lifecycle and new session base ([#74](https://github.com/os-factory/har/issues/74)) ([eb9cbcf](https://github.com/os-factory/har/commit/eb9cbcfcd943ac45678c37376c15d4a040cd033b))
* **control:** unregister repositories from CLI and Mission Control ([#76](https://github.com/os-factory/har/issues/76)) ([ffb9ec7](https://github.com/os-factory/har/commit/ffb9ec74dec9c3a43d57b4c7cd6cf71b7b2de146))

## [0.18.1](https://github.com/os-factory/har/compare/v0.18.0...v0.18.1) (2026-07-23)


### Bug Fixes

* **control:** stop counting session worktrees as repositories ([#72](https://github.com/os-factory/har/issues/72)) ([0ea4a8e](https://github.com/os-factory/har/commit/0ea4a8e30c4173e88efddbe2a27b408f58dadf3a))

# [0.18.0](https://github.com/os-factory/har/compare/v0.17.0...v0.18.0) (2026-07-22)


### Features

* **telemetry:** Cursor/Claude/Codex via OTEL hooks ([#71](https://github.com/os-factory/har/issues/71)) ([0bb7fd1](https://github.com/os-factory/har/commit/0bb7fd1a953ee97949f0b5673c65f973b004b1fd))

# [0.17.0](https://github.com/os-factory/har/compare/v0.16.2...v0.17.0) (2026-07-22)


### Features

* **env:** wire --purpose through CLI and MCP launch ([#69](https://github.com/os-factory/har/issues/69)) ([0c49762](https://github.com/os-factory/har/commit/0c497621239a159b9b75e7299dedbe3d827d30a9))

## [0.16.2](https://github.com/os-factory/har/compare/v0.16.1...v0.16.2) (2026-07-22)


### Bug Fixes

* **control:** clear ghost worktrees after slot teardown ([#70](https://github.com/os-factory/har/issues/70)) ([2feac6a](https://github.com/os-factory/har/commit/2feac6a5d5ae4558d6f7cf27b3b3430d67cf5c5e))

## [0.16.1](https://github.com/os-factory/har/compare/v0.16.0...v0.16.1) (2026-07-21)


### Bug Fixes

* **control:** restore Prisma CLI boot in Docker image ([#67](https://github.com/os-factory/har/issues/67)) ([5f4b5eb](https://github.com/os-factory/har/commit/5f4b5ebdea277b0760226f6f6a80f5bed52c129c))

# [0.16.0](https://github.com/os-factory/har/compare/v0.15.0...v0.16.0) (2026-07-21)


### Bug Fixes

* **docs:** hide newsletter spam trap ([#63](https://github.com/os-factory/har/issues/63)) ([c189cd9](https://github.com/os-factory/har/commit/c189cd9c7579cd56dcbc117997a51571a11a01f6))


### Features

* **control:** align Mission Control palette with docs landing ([#65](https://github.com/os-factory/har/issues/65)) ([6e9600b](https://github.com/os-factory/har/commit/6e9600bd4aabe8476bc75849263ee270be96d09e))

# [0.15.0](https://github.com/os-factory/har/compare/v0.14.2...v0.15.0) (2026-07-21)


### Features

* **docs:** replace docs landing with marketing website ([#61](https://github.com/os-factory/har/issues/61)) ([83f1ca0](https://github.com/os-factory/har/commit/83f1ca003e38bb5bf0a369b62d85a2b1ea93a43b))

## [0.14.2](https://github.com/os-factory/har/compare/v0.14.1...v0.14.2) (2026-07-21)


### Bug Fixes

* unify agent slot limits on stages.json and prefer MCP/CLI hints ([#59](https://github.com/os-factory/har/issues/59)) ([4b5e065](https://github.com/os-factory/har/commit/4b5e065f2306ae5fbeb068a4f0e5819d0b6f5b62))

## [0.14.1](https://github.com/os-factory/har/compare/v0.14.0...v0.14.1) (2026-07-21)


### Bug Fixes

* ship harness gitignore via npm-safe gitignore.template ([#58](https://github.com/os-factory/har/issues/58)) ([5211e7e](https://github.com/os-factory/har/commit/5211e7ebbe0ffc572b9bdbaa481241a8613024a9))

# [0.14.0](https://github.com/os-factory/har/compare/v0.13.1...v0.14.0) (2026-07-17)


### Features

* **control:** Mission Control IA, richer OTEL, and board polish ([#57](https://github.com/os-factory/har/issues/57)) ([2fb79db](https://github.com/os-factory/har/commit/2fb79dbddc3c886a5d887ff13a712249d7bee9a7))

## [0.13.1](https://github.com/os-factory/har/compare/v0.13.0...v0.13.1) (2026-07-17)


### Bug Fixes

* har env init --no-agents no longer crashes ([#56](https://github.com/os-factory/har/issues/56)) ([97d8c32](https://github.com/os-factory/har/commit/97d8c32692430d754cc20199ffec47615eb97cf3))

# [0.13.0](https://github.com/os-factory/har/compare/v0.12.1...v0.13.0) (2026-07-17)


### Features

* **control:** run Mission Control on embedded SQLite, drop docker-compose ([#54](https://github.com/os-factory/har/issues/54)) ([93c40ff](https://github.com/os-factory/har/commit/93c40ff1e3eaca85904175a9926b6989ae7b2f6c))

## [0.12.1](https://github.com/os-factory/har/compare/v0.12.0...v0.12.1) (2026-07-16)


### Bug Fixes

* Docker build stage + publish Docker before npm ([#53](https://github.com/os-factory/har/issues/53)) ([863eb16](https://github.com/os-factory/har/commit/863eb16d7ad2a4b184ed6b7c2d9ac470890d66ad))

# [0.12.0](https://github.com/os-factory/har/compare/v0.11.0...v0.12.0) (2026-07-16)


### Features

* Claude Code and Codex usage telemetry in Mission Control ([#52](https://github.com/os-factory/har/issues/52)) ([87d876c](https://github.com/os-factory/har/commit/87d876ce88116a6e1f9784a14a3b593a64c7e869))

# [0.11.0](https://github.com/os-factory/har/compare/v0.10.0...v0.11.0) (2026-07-12)


### Features

* improve stages flow and setup ([#49](https://github.com/os-factory/har/issues/49)) ([a4bc31f](https://github.com/os-factory/har/commit/a4bc31f217fecae12b32a4e891bf9143f86fca73))

# [0.10.0](https://github.com/os-factory/har/compare/v0.9.0...v0.10.0) (2026-07-12)


### Features

* plugin claude, codex, cursor support ([#48](https://github.com/os-factory/har/issues/48)) ([26d07b3](https://github.com/os-factory/har/commit/26d07b3ea0096b021c80b23c893bc5de2e971a1b))

# [0.9.0](https://github.com/os-factory/har/compare/v0.8.0...v0.9.0) (2026-07-11)


### Features

* support apple silicon and linux cmd ([#47](https://github.com/os-factory/har/issues/47)) ([f6213d0](https://github.com/os-factory/har/commit/f6213d0d04541f324ea588ad60db01805dcd5d98))

# [0.8.0](https://github.com/os-factory/har/compare/v0.7.0...v0.8.0) (2026-07-11)


### Features

* **control:** add change batch diff viewer in Mission Control ([#46](https://github.com/os-factory/har/issues/46)) ([b2f5c45](https://github.com/os-factory/har/commit/b2f5c45cc403ede780a1f473f11e2087147ed871))

# [0.7.0](https://github.com/os-factory/har/compare/v0.6.0...v0.7.0) (2026-07-10)


### Bug Fixes

* **maintain:** improve ability to maintain har ([#45](https://github.com/os-factory/har/issues/45)) ([3d3a3af](https://github.com/os-factory/har/commit/3d3a3afeaff533fd337e82df5f9f4c27a0e06f4b))


### Features

* **benchmark:** two-phase HAR setup with budget retries and cache invalidation ([#39](https://github.com/os-factory/har/issues/39)) ([e859cc8](https://github.com/os-factory/har/commit/e859cc87acab11c399f14718e889847993a59b09)), closes [#28](https://github.com/os-factory/har/issues/28) [#19](https://github.com/os-factory/har/issues/19)
* resume failed launch without --replace ([#38](https://github.com/os-factory/har/issues/38)) ([#44](https://github.com/os-factory/har/issues/44)) ([3f9b7eb](https://github.com/os-factory/har/commit/3f9b7ebfca7d286ab1a006e438aa99223e80eea0))

# [0.6.0](https://github.com/os-factory/har/compare/v0.5.0...v0.6.0) (2026-07-09)


### Features

* language-agnostic launch provisioning across HAR profiles ([#32](https://github.com/os-factory/har/issues/32)) ([39d6960](https://github.com/os-factory/har/commit/39d69601c1fdf53a67e877594765da897213ad9f)), closes [#21](https://github.com/os-factory/har/issues/21)

# [0.5.0](https://github.com/os-factory/har/compare/v0.4.0...v0.5.0) (2026-07-08)


### Bug Fixes

* **ci:** avoid publishing on specific scope ([#29](https://github.com/os-factory/har/issues/29)) ([b298c59](https://github.com/os-factory/har/commit/b298c592fd43e015599b1730513ebc0f77816ece))
* **ci:** wrong config ([#30](https://github.com/os-factory/har/issues/30)) ([c2bfd07](https://github.com/os-factory/har/commit/c2bfd074a9e43ed2c2493b2f6a1ecea838b5d5fc))


### Features

* tiered verify, smoke pre-fix gate, and benchmark adapt prompt reuse ([#31](https://github.com/os-factory/har/issues/31)) ([6d7c89a](https://github.com/os-factory/har/commit/6d7c89aecaa423c687919dbef0b39db5e7ad71f6)), closes [#22](https://github.com/os-factory/har/issues/22) [#20](https://github.com/os-factory/har/issues/20) [#23](https://github.com/os-factory/har/issues/23)

# [0.4.0](https://github.com/os-factory/har/compare/v0.3.0...v0.4.0) (2026-07-08)


### Features

* **benchmark:** swebench har benchmark ([#26](https://github.com/os-factory/har/issues/26)) ([e779ebf](https://github.com/os-factory/har/commit/e779ebf9518f0be1529bad918ad6faa8a37d53fd)), closes [19-#25](https://github.com/19-/issues/25)

# [0.3.0](https://github.com/os-factory/har/compare/v0.2.0...v0.3.0) (2026-07-08)


### Features

* **harness:** improve slot resilience and readiness guidance ([#17](https://github.com/os-factory/har/issues/17)) ([d99f0bb](https://github.com/os-factory/har/commit/d99f0bb205cd7fefda86ae9e3122549df0bf24ed))

# [0.2.0](https://github.com/os-factory/har/compare/v0.1.0...v0.2.0) (2026-07-07)


### Bug Fixes

* **ci:** allow release commit ([608dc63](https://github.com/os-factory/har/commit/608dc63370f517b4c481f1c21ec4718561976346))
* **ci:** protect deployment ([791b17e](https://github.com/os-factory/har/commit/791b17eeb01ef1d55a73f8febe40a1a684961024))
* **ci:** remove duplicates CI run tests ([5299d00](https://github.com/os-factory/har/commit/5299d000684374ee1e7215273a689a6d7fd1c34e))
* **ci:** remove permissions of issues ([6be6604](https://github.com/os-factory/har/commit/6be66044e1f116f212c8b50fa0e9e472a59ad22d))
* **ci:** update repo url and fix tests ([c430136](https://github.com/os-factory/har/commit/c430136f53c082398b2f5574181a8af2a289ce07))
* **ci:** use the right secrets ([3199433](https://github.com/os-factory/har/commit/3199433fa27cab28f44c3479f19a3a753c796722))
* **verify:** keep failed steps when output exceeds 50 lines ([#16](https://github.com/os-factory/har/issues/16)) ([39757c9](https://github.com/os-factory/har/commit/39757c990deb54ec51f044d5d20df792196899b9))
* **verify:** use portable millisecond clock on macOS/BSD ([#15](https://github.com/os-factory/har/issues/15)) ([1864a92](https://github.com/os-factory/har/commit/1864a92714a8be80ef7706b40a3ce5b101b6ae82))


### Features

* bump version to 0.1.1 ([d518964](https://github.com/os-factory/har/commit/d518964e46ee2e439404bdbdef90a787e40b3e2a))

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Release process

Only **`@osfactory/har`** is published to npm. `@har/control` and `@har/schemas` stay
private in the monorepo and ship with the repo / Docker image instead.

Releases are cut automatically when conventional commits merge to `main`. The
[Release workflow](.github/workflows/release.yml) verifies, publishes `@osfactory/har`
to npm, creates the GitHub Release + tag, and pushes `theosfactory/har-control`
(semver tags plus `latest`) in one pipeline. See
[CONTRIBUTING.md](./CONTRIBUTING.md#releases) for maintainer setup.

### Semver policy

| Bump | When | Examples |
|------|------|----------|
| **Patch** | Bug fixes, template tweaks, docs that affect bundled harness files | `fix: correct verify.sh exit code parsing`, `fix: update har-boilerplate launch.sh` |
| **Minor** | New CLI flags, MCP tools, backward-compatible features | `feat: add har env runs export`, `feat(mcp): expose har_list_stages` |
| **Major** | Breaking harness contract, CLI API, or run-record format changes | `feat!: rename stage kinds in stages.json`, `BREAKING CHANGE: drop run JSON v1` |

Commit prefixes map to bumps via [Conventional Commits](https://www.conventionalcommits.org/)
(`fix:` → patch, `feat:` → minor, `feat!:` / `BREAKING CHANGE:` → major).

## [Unreleased]

### Changed

- Public license is **AGPL-3.0-only** with dual-licensing docs (CLA, commercial license, trademark policy)
- GitHub home moved to [antoineFrau/har](https://github.com/antoineFrau/har)

## [0.1.0] - 2026-07-02

First public npm release of `@osfactory/har`.

### Added

- `har env` commands: init, maintain, launch, verify, status, teardown, add-stage
- `har control` commands for local Mission Control (Docker Compose)
- HAR MCP server (`har mcp`) with generic stage and run-history tools
- Bundled `.har/` harness templates (web app and CLI profiles)
- Optional Playwright stage template (`har env add-stage playwright`)
- Run history under `.har/runs/` when using CLI or MCP (not raw shell scripts)

[Unreleased]: https://github.com/antoineFrau/har/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/antoineFrau/har/releases/tag/v0.1.0
