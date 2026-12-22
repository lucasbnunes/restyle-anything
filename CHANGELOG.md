# Changelog

## [1.0.1](https://github.com/lucasbnunes/restyle-anything/compare/v1.0.0...v1.0.1) (2026-12-22)


### Bug Fixes

* **mcp-server:** harden watcher settle/debounce and retry transient storage errors ([#18](https://github.com/lucasbnunes/restyle-anything/issues/18)) ([9679664](https://github.com/lucasbnunes/restyle-anything/commit/967966467c4a370ee4238c39e2aa0c80c0353a61))

## [1.0.0](https://github.com/lucasbnunes/restyle-anything/compare/v0.2.2...v1.0.0) (2026-12-18)


### ⚠ BREAKING CHANGES

* rename Redesign Anything to Restyle Anything ([#16](https://github.com/lucasbnunes/restyle-anything/issues/16))

### Code Refactoring

* rename Redesign Anything to Restyle Anything ([#16](https://github.com/lucasbnunes/restyle-anything/issues/16)) ([958006c](https://github.com/lucasbnunes/restyle-anything/commit/958006cc6e88e46972fb413c5306121db5038c97))

## [0.2.2](https://github.com/lucasbnunes/redesign-anything/compare/v0.2.1...v0.2.2) (2026-12-16)


### Bug Fixes

* **mcp-server:** register internal stylesheet writes before they hit disk ([#14](https://github.com/lucasbnunes/redesign-anything/issues/14)) ([e799128](https://github.com/lucasbnunes/redesign-anything/commit/e7991287b31eb6fa6c5ab9cf1465e03b9bb0a62b))

## [0.2.1](https://github.com/lucasbnunes/redesign-anything/compare/v0.2.0...v0.2.1) (2026-12-16)


### Bug Fixes

* **extension:** rename release zip to redesign-anything-chrome-extension ([#12](https://github.com/lucasbnunes/redesign-anything/issues/12)) ([b00f9ff](https://github.com/lucasbnunes/redesign-anything/commit/b00f9ff60adbd81d766d5e0db16578955fffb7c0))

## [0.2.0](https://github.com/lucasbnunes/redesign-anything/compare/v0.1.0...v0.2.0) (2026-12-16)


### Features

* **content:** add a dark floating control palette ([903b7c0](https://github.com/lucasbnunes/redesign-anything/commit/903b7c0918f7dadf37eca4f28aced36fda260f6f))
* **content:** ephemeral cssPreviews overlay with stale-version guard ([5235464](https://github.com/lucasbnunes/redesign-anything/commit/5235464c888000038f783038571c81a7124f250f))
* **content:** lazy isolated floating toggle with origin pause, dragging, and capture hiding ([8e7c70f](https://github.com/lucasbnunes/redesign-anything/commit/8e7c70f2f20105417a4bdf58d652a175b1f4465f))
* **extension:** add background browser dispatch and serialized screenshot service ([6ecde2a](https://github.com/lucasbnunes/redesign-anything/commit/6ecde2a833693d44fabee9e9ab1944ea4fada49c))
* **extension:** add content-script inspection, capture tokens, and message listener ([3087822](https://github.com/lucasbnunes/redesign-anything/commit/30878229bf335b60c95afd5ef4cf2506e29beba9))
* **extension:** add generation-protected storage reconciliation ([ba23dfe](https://github.com/lucasbnunes/redesign-anything/commit/ba23dfe4e6720118d1ff0e1167475473d0b29578))
* **extension:** add guarded origin cache adapter ([514c923](https://github.com/lucasbnunes/redesign-anything/commit/514c92383c810e537afa58d0f1bbec01f9b299a2))
* **extension:** add mutation recovery and SPA navigation reconciliation ([e4a5a79](https://github.com/lucasbnunes/redesign-anything/commit/e4a5a7969158d494c791057826de499a13431a59))
* **extension:** add MV3 background sync worker with keep-alive and reconnect ([ae54ba2](https://github.com/lucasbnunes/redesign-anything/commit/ae54ba22be0215e28a00704902996b514c73f97a))
* **extension:** add validated user-control runtime bridge with serialized background mutations ([07fa041](https://github.com/lucasbnunes/redesign-anything/commit/07fa04134a1f021d04eefd89e41ee87b996a3627))
* **extension:** apply new visual identity and logos ([#6](https://github.com/lucasbnunes/redesign-anything/issues/6)) ([9035183](https://github.com/lucasbnunes/redesign-anything/commit/9035183ee7b6458a2de0dbc8310117511cc51207))
* **extension:** apply preview updates from the leader ([3cfcc4b](https://github.com/lucasbnunes/redesign-anything/commit/3cfcc4bcbd0124673e6688a97c57d63e0174aa9c))
* **extension:** configure MV3 manifest boundary and pass full workspace verification ([2136d46](https://github.com/lucasbnunes/redesign-anything/commit/2136d46a6038318cccd5bf76f3ee3d737f5ce487))
* **extension:** fail fast when the capture target is hidden ([5047564](https://github.com/lucasbnunes/redesign-anything/commit/5047564e872637fd8c6219bac0ae3157db9b4f48))
* **extension:** preview the snap corner while dragging ([7a769d0](https://github.com/lucasbnunes/redesign-anything/commit/7a769d02d189f1646017d360a3258e0bf86d0345))
* **extension:** replace content entry with cache-restore injector and idempotent convergence ([4b534f3](https://github.com/lucasbnunes/redesign-anything/commit/4b534f349eb8387383451908b6f5a5ab98399e3c))
* **extension:** report paint barrier timeout facts ([7b3a7d8](https://github.com/lucasbnunes/redesign-anything/commit/7b3a7d85dccf068a06b967b024a8248b80e5c5e4))
* **extension:** run the injector as a standalone document_start entry ([b50ea41](https://github.com/lucasbnunes/redesign-anything/commit/b50ea41881f0508d3e2ade930992f9f3eb5d8d3f))
* **extension:** set the extension display name ([092cdbe](https://github.com/lucasbnunes/redesign-anything/commit/092cdbee753858002cf9356d6ff42a4a335362c4))
* **extension:** start floating control minimized with logo pill ([#8](https://github.com/lucasbnunes/redesign-anything/issues/8)) ([0746f23](https://github.com/lucasbnunes/redesign-anything/commit/0746f23c7a023d4e8de3259a8125fe7912ed888e))
* **mcp-server:** add browser tools, leader broker, and follower forwarding ([7b052e9](https://github.com/lucasbnunes/redesign-anything/commit/7b052e9ec87cfb71c0c417658017bcbc921fac66))
* **mcp-server:** add durable rule storage, CSS revisions, stylesheet watcher, and CLI entry ([aa1229d](https://github.com/lucasbnunes/redesign-anything/commit/aa1229dd6442b53fefbd79eef2954e01fb7aac9a))
* **mcp-server:** add loopback bridge, follower failover, and extension sync ([6c6fb47](https://github.com/lucasbnunes/redesign-anything/commit/6c6fb47e15b868d159f6b38b93f42ef661f23d72))
* **mcp-server:** add preview rule service and delivery ([a20c8c3](https://github.com/lucasbnunes/redesign-anything/commit/a20c8c313b5e6378b99386c0a48894c97db950e5))
* **mcp-server:** add rule service, patch/revert operations, and MCP stdio tools ([9cfe696](https://github.com/lucasbnunes/redesign-anything/commit/9cfe696e744170e30d58d4bf4847da1cefd9ac31))
* **popup:** toolbar Popup with connection, origin, rule controls, and Side Panel entry ([dc51fdb](https://github.com/lucasbnunes/redesign-anything/commit/dc51fdbff2c61e5aa30dd2d9c714cda6cefd5ed8))
* **release:** add Release Please automation and release CD pipeline ([#9](https://github.com/lucasbnunes/redesign-anything/issues/9)) ([64a4c37](https://github.com/lucasbnunes/redesign-anything/commit/64a4c37f29a641b9b4d4e4100280dee33cf129c9))
* scaffold npm workspaces with shared tsconfig and vitest projects ([5c1fe15](https://github.com/lucasbnunes/redesign-anything/commit/5c1fe15f1f6c2781c60b2a05fba7bf677a619813))
* **shared:** add active-rule selection and cascade comparator ([697fa0a](https://github.com/lucasbnunes/redesign-anything/commit/697fa0acdd1b98935f11b7ce91b14229caf3b8ef))
* **shared:** add atomic CSS patcher, rule reconciliation, and RPC schemas ([d83f7f6](https://github.com/lucasbnunes/redesign-anything/commit/d83f7f6a96eabd00266bf5d1ed30a27c8ab17e78))
* **shared:** add browser RPC contracts for tabs, inspection, and screenshots ([eb29c38](https://github.com/lucasbnunes/redesign-anything/commit/eb29c38bfeef196f5bf0185b423dac6dc1403451))
* **shared:** add five-mode URL matcher with fail-closed patterns ([471f6d4](https://github.com/lucasbnunes/redesign-anything/commit/471f6d42e8d58dba03d63d5912c2955f23a62697))
* **shared:** add preview rule contract ([4e1830c](https://github.com/lucasbnunes/redesign-anything/commit/4e1830c4d47d46f28742800c801118870ef66427))
* **shared:** add StyleRule and RuleRevision zod schemas ([cab7e12](https://github.com/lucasbnunes/redesign-anything/commit/cab7e1212467429c8e2f9e983043a41d9cdfeff6))
* **shared:** shared revision helpers and ephemeral CSS preview schemas ([8daa805](https://github.com/lucasbnunes/redesign-anything/commit/8daa805894bb255ad2f9a20676f7a3d56480fba0))
* **sidepanel:** add a CodeMirror CSS editor component ([5635fb8](https://github.com/lucasbnunes/redesign-anything/commit/5635fb8f084523f15e26e4106fbda7e9f927eefe))
* **sidepanel:** add page-matching rule selector ([67f0c5f](https://github.com/lucasbnunes/redesign-anything/commit/67f0c5f52a128381b9668223502236a293c8ede9))
* **sidepanel:** add rule views and unsaved-draft navigation guard ([64e2abe](https://github.com/lucasbnunes/redesign-anything/commit/64e2abe4e61520be794c704b1dbd8965a5161d19))
* **sidepanel:** create/edit/delete editor with debounced live preview ([d1a0cc6](https://github.com/lucasbnunes/redesign-anything/commit/d1a0cc665ba8eecbc86cf6e6a05fa37f874e29c4))
* **sidepanel:** edit rule CSS with CodeMirror ([ddc0796](https://github.com/lucasbnunes/redesign-anything/commit/ddc079663ba01eba8ce878402e35ca785f0da367))
* **sidepanel:** match the CSS editor theme ([e70e340](https://github.com/lucasbnunes/redesign-anything/commit/e70e340c09bfd479d4c9ba0202dd1ef68f0cee30))
* **sidepanel:** revision history dropdown with connected-only revert and undo ([aea4381](https://github.com/lucasbnunes/redesign-anything/commit/aea4381187d35529df85f7370f5566bd3b4426f7))
* **sidepanel:** rule manager shell with grouped list and tab highlighting ([5a91de0](https://github.com/lucasbnunes/redesign-anything/commit/5a91de069dc7a87a2de8a35716b1e6b0381e9ad2))
* **theme:** apply the custom HeroUI palette and Instrument Sans ([c73fef1](https://github.com/lucasbnunes/redesign-anything/commit/c73fef19ffbb62942283ff6b53ab978791ccf2f1))
* **theme:** follow the system color scheme ([8718a2c](https://github.com/lucasbnunes/redesign-anything/commit/8718a2caeabc996efc64b6581f10ed9a24fa3224))
* **user-control:** sync flush and connected-only revert_rule forwarding ([8eaf371](https://github.com/lucasbnunes/redesign-anything/commit/8eaf3715fc218a8e38dabfa8d746496d7655b0a8))
* **user-control:** upsert_rule and delete_rule operations with server-mirrored semantics ([41844ba](https://github.com/lucasbnunes/redesign-anything/commit/41844bafee159426546d705820b720da4419804a))


### Bug Fixes

* **ci:** exclude generated changelog from biome checks ([#11](https://github.com/lucasbnunes/redesign-anything/issues/11)) ([fdd327b](https://github.com/lucasbnunes/redesign-anything/commit/fdd327bd5f5c43acb7542fa44c048722e2f35d05))
* **extension:** grant &lt;all_urls&gt; for capture, prune hidden roots; test(verify): live browser-tool evidence ([8861997](https://github.com/lucasbnunes/redesign-anything/commit/8861997eaba438618a61a16c767510c82e930941))
* **mcp-server:** fix watcher committing empty content read mid-write ([#7](https://github.com/lucasbnunes/redesign-anything/issues/7)) ([e00fb6d](https://github.com/lucasbnunes/redesign-anything/commit/e00fb6d2d49373bcea24a3bc3022c9860879eef5))
* **shared:** import URLPattern polyfill statically to allow MV3 service worker registration ([cfb376c](https://github.com/lucasbnunes/redesign-anything/commit/cfb376ca8b7249d8a982b5fc59c42e1b570ecd15))
