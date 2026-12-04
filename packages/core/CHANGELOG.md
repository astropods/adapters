# Change Log

All notable changes to this project will be documented in this file.
See [Conventional Commits](https://conventionalcommits.org) for commit guidelines.

## [0.16.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.15.1...@astropods/adapter-core@0.16.0) (2026-12-04)


### Features

* **core:** show images staged on the files volume to the model ([#133](https://github.com/astropods/adapters/issues/133)) ([32da07c](https://github.com/astropods/adapters/commit/32da07c274b1992870437a35e1ae01a5ab4ed25c))


### Bug Fixes

* **core:** send agent config and registration again when the messaging stream reconnects ([#132](https://github.com/astropods/adapters/issues/132)) ([bf3c670](https://github.com/astropods/adapters/commit/bf3c670a2fa4f4da59039a16b43dd221163963e1))



## [0.15.1](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.15.0...@astropods/adapter-core@0.15.1) (2026-11-04)


### Bug Fixes

* **core:** keep raw agent errors out of the chat ([#127](https://github.com/astropods/adapters/issues/127)) ([687912c](https://github.com/astropods/adapters/commit/687912c4d1befcc34424f4ea4c2a26efcda5a842))



## [0.15.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.14.0...@astropods/adapter-core@0.15.0) (2026-11-03)


### Features

* let framework agents read and return files ([#120](https://github.com/astropods/adapters/issues/120)) ([cd99779](https://github.com/astropods/adapters/commit/cd997797f320cad7ac10b9f3bebeab8e69e49bfd))
* pass the model a chat user picks to every adapter ([#107](https://github.com/astropods/adapters/issues/107)) ([c493432](https://github.com/astropods/adapters/commit/c493432b6ac1e3ddfeea8a731f97c1822acb8d51))



## [0.14.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.13.1...@astropods/adapter-core@0.14.0) (2026-10-12)


### Features

* pass the sender's name to every adapter ([#102](https://github.com/astropods/adapters/issues/102)) ([93541dc](https://github.com/astropods/adapters/commit/93541dcae74e8d59e57c656605b46ea39b1ac34c)), closes [astropods/astro#3126](https://github.com/astropods/astro/issues/3126) [astropods/astro#3126](https://github.com/astropods/astro/issues/3126) [astropods/astro#3126](https://github.com/astropods/astro/issues/3126) [astropods/astro#3126](https://github.com/astropods/astro/issues/3126) [astropods/astro#3126](https://github.com/astropods/astro/issues/3126)
* replace agent memory from the chat branch on an edit ([#101](https://github.com/astropods/adapters/issues/101)) ([3df2495](https://github.com/astropods/adapters/commit/3df2495352361ddaaf35ec571d9787e05c1fb35e))


### Bug Fixes

* trace AI SDK 7 agents and make agent errors traceable ([#98](https://github.com/astropods/adapters/issues/98)) ([7391944](https://github.com/astropods/adapters/commit/7391944a618e26d7273a0912ebf36ac702ba7cf1))



## [0.13.1](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.13.0...@astropods/adapter-core@0.13.1) (2026-09-30)


### Bug Fixes

* **core:** log connection token requests, never the token ([dd5bcd7](https://github.com/astropods/adapters/commit/dd5bcd73b7dc5c3c1d85adb2d58354028065367f))



## [0.13.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.12.1...@astropods/adapter-core@0.13.0) (2026-09-30)


### Features

* **core:** fetch the chatting user's connection tokens ([053bec1](https://github.com/astropods/adapters/commit/053bec1ae3b4358ba105dff45e9b9450fd8cea06))
* **core:** put the provider first in getToken, and add the Python client ([87f553c](https://github.com/astropods/adapters/commit/87f553cd551e7518d1e447293d4205593e4bd0a2))
* **core:** tell sandbox refusals apart by the code the server sends ([ec4c8c0](https://github.com/astropods/adapters/commit/ec4c8c00adbfc9f6a482b7f3008738d24b1eec25))



## [0.12.1](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.12.0...@astropods/adapter-core@0.12.1) (2026-09-23)


### Bug Fixes

* **core:** poll a preparing sandbox on 202 rather than 503 ([fc0c9ab](https://github.com/astropods/adapters/commit/fc0c9ab71d7a73ea7060d71e8e2ac68f3b4c0a4c))
* **core:** wait out a sandbox the server is still preparing ([f5be4b1](https://github.com/astropods/adapters/commit/f5be4b14471a3e6da05172d1fdaa5e0f2a286f0f))



## [0.12.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.11.0...@astropods/adapter-core@0.12.0) (2026-09-18)


### Features

* **core:** a sandbox client for agents ([#83](https://github.com/astropods/adapters/issues/83)) ([7927008](https://github.com/astropods/adapters/commit/7927008a122ee276c7b65052df1dc3e41f44849e))



## [0.11.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.10.0...@astropods/adapter-core@0.11.0) (2026-09-14)


### Features

* **auth:** enforce custom-interface grants from adapter-core ([92200ad](https://github.com/astropods/adapters/commit/92200ad3d20c591807d61f727fa170580936217a))


### Bug Fixes

* **auth:** authorize anonymous callers, require a token subject ([3e43151](https://github.com/astropods/adapters/commit/3e431510d28428f00eb2a07f2a02dd437d381999))



## [0.10.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.9.1...@astropods/adapter-core@0.10.0) (2026-08-31)


### Features

* **core,core-py:** expose saveConversation and getThreadHistory on StreamOptions ([#74](https://github.com/astropods/adapters/issues/74)) ([d6abb78](https://github.com/astropods/adapters/commit/d6abb7844e0f0d736ea8fb9ae3f4fae242a2acf0))



## [0.9.1](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.9.0...@astropods/adapter-core@0.9.1) (2026-08-10)

**Note:** Version bump only for package @astropods/adapter-core





## [0.9.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.8.0...@astropods/adapter-core@0.9.0) (2026-07-31)


### Features

* **adapters:** forward inbound images to the model (StreamOptions.images + Mastra multimodal) ([#71](https://github.com/astropods/adapters/issues/71)) ([274a484](https://github.com/astropods/adapters/commit/274a484ff4a0aad24e608fb0bc87ab88d7093edf))



## [0.8.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.7.0...@astropods/adapter-core@0.8.0) (2026-07-16)


### Features

* message attachments + onFile output hook (agent SDK) ([#66](https://github.com/astropods/adapters/issues/66)) ([f71ebc5](https://github.com/astropods/adapters/commit/f71ebc550c7f26023588c0f0c4b15a6f57e6b88f))



## [0.7.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.6.1...@astropods/adapter-core@0.7.0) (2026-07-10)


### Features

* **core:** agent-side render()/elicit() bridge for Renderables ([#59](https://github.com/astropods/adapters/issues/59)) ([a59d1b8](https://github.com/astropods/adapters/commit/a59d1b8330dc23ec2c6fbc0db7f04331d660e1d5))
* supply traceparent helper in core packages ([#64](https://github.com/astropods/adapters/issues/64)) ([fc10fb9](https://github.com/astropods/adapters/commit/fc10fb9dd5186a3e404d6e5b103beaaeceeab97a))



## [0.6.1](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.6.0...@astropods/adapter-core@0.6.1) (2026-07-06)


### Bug Fixes

* **chat:** honor stop-generation by aborting the model call ([#58](https://github.com/astropods/adapters/issues/58)) ([284106c](https://github.com/astropods/adapters/commit/284106c95bf736143c4749b0b81ead475c6348ab))



## [0.6.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.4.1...@astropods/adapter-core@0.6.0) (2026-06-17)


### Features

* **ai-sdk:** add Vercel AI SDK adapter ([#50](https://github.com/astropods/adapters/issues/50)) ([3f783b0](https://github.com/astropods/adapters/commit/3f783b0e94f816531aa7603c8b03893cfde3a34f))
* **core:** instrument outbound fetch with OpenTelemetry ([#48](https://github.com/astropods/adapters/issues/48)) ([4243b9e](https://github.com/astropods/adapters/commit/4243b9e4d6abc90dd2b18465e141ff150ce12f75))



## [0.5.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.4.1...@astropods/adapter-core@0.5.0) (2026-06-17)


### Features

* **ai-sdk:** add Vercel AI SDK adapter ([#50](https://github.com/astropods/adapters/issues/50)) ([3f783b0](https://github.com/astropods/adapters/commit/3f783b0e94f816531aa7603c8b03893cfde3a34f))
* **core:** instrument outbound fetch with OpenTelemetry ([#48](https://github.com/astropods/adapters/issues/48)) ([4243b9e](https://github.com/astropods/adapters/commit/4243b9e4d6abc90dd2b18465e141ff150ce12f75))



## [0.4.1](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.3.0...@astropods/adapter-core@0.4.1) (2026-06-05)

**Note:** Version bump only for package @astropods/adapter-core





## [0.4.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.1.0...@astropods/adapter-core@0.4.0) (2026-06-05)


### Features

* **core, core-py:** add on_feedback hook for inbound platform feedback ([c1ac7fa](https://github.com/astropods/adapters/commit/c1ac7fa80a35aa95d434dabddb3a06e0002bd56b))
* **core:** expose PlatformContext to adapters via StreamOptions ([ab6e309](https://github.com/astropods/adapters/commit/ab6e3097f184a3c20c0386dd22914f2fc12867ec))
* structured JSON logging for Loki level detection ([233d6b2](https://github.com/astropods/adapters/commit/233d6b2b4833411f5826cca6198c63f6507c30bd))


### Bug Fixes

* **adapters:** backfill empty user_id with "anonymous" before tracing ([#40](https://github.com/astropods/adapters/issues/40)) ([5ec841f](https://github.com/astropods/adapters/commit/5ec841f38e74f17493e38da4ff324d567034af50))
* preserve DEBUG env var behavior and update tests for pino logger ([1be5e88](https://github.com/astropods/adapters/commit/1be5e88135cd439e83c908affd2ccf358aaf6333))



## [0.3.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.2.0...@astropods/adapter-core@0.3.0) (2026-06-05)


### Features

* **core:** expose PlatformContext to adapters via StreamOptions ([ab6e309](https://github.com/astropods/adapters/commit/ab6e3097f184a3c20c0386dd22914f2fc12867ec))



## [0.2.0](https://github.com/astropods/adapters/compare/@astropods/adapter-core@0.1.0...@astropods/adapter-core@0.2.0) (2026-06-01)


### Features

* **core, core-py:** add on_feedback hook for inbound platform feedback ([c1ac7fa](https://github.com/astropods/adapters/commit/c1ac7fa80a35aa95d434dabddb3a06e0002bd56b))
* structured JSON logging for Loki level detection ([233d6b2](https://github.com/astropods/adapters/commit/233d6b2b4833411f5826cca6198c63f6507c30bd))


### Bug Fixes

* **adapters:** backfill empty user_id with "anonymous" before tracing ([#40](https://github.com/astropods/adapters/issues/40)) ([5ec841f](https://github.com/astropods/adapters/commit/5ec841f38e74f17493e38da4ff324d567034af50))
* preserve DEBUG env var behavior and update tests for pino logger ([1be5e88](https://github.com/astropods/adapters/commit/1be5e88135cd439e83c908affd2ccf358aaf6333))



## 0.1.0 (2026-03-09)


### Features

* add audio support to adapter interface ([d059066](https://github.com/astropods/adapters/commit/d05906643f761cd370be9be5de011aab061a57dd))
* **audio:** add transcript hook, diagnostic logging, and lerna publish-local ([fecf60c](https://github.com/astropods/adapters/commit/fecf60c713dace170236f94bdc8c9fbdfc8f1f61))


### Bug Fixes

* **audio:** set up audioAsReadable on audioConfig to avoid race condition ([fcf58f2](https://github.com/astropods/adapters/commit/fcf58f29f690ddffa0e1faab1e287cc8b6ac6fd3))
* **audio:** support concurrent audio messages with a Map ([b267776](https://github.com/astropods/adapters/commit/b2677760f16f46d8ce84659a4672329c6fa443b0))
* **audio:** warn when audioConfig arrives before pending audio message ([71d2f91](https://github.com/astropods/adapters/commit/71d2f919cfc14687140513fe7ec9ddf105248adc))
* handle [audio] messages correctly and add diagnostic logging ([b899694](https://github.com/astropods/adapters/commit/b899694234d931e46b57971d5203017369dac428))



## 0.0.9 (2026-02-25)

**Note:** Version bump only for package @astropods/adapter-core





## 0.0.8 (2026-02-24)

**Note:** Version bump only for package @astropods/adapter-core





## 0.0.7 (2026-02-24)

**Note:** Version bump only for package @astropods/adapter-core





## 0.0.6 (2026-02-24)

**Note:** Version bump only for package @astropods/adapter-core





## 0.0.5 (2026-02-24)

**Note:** Version bump only for package @astropods/adapter-core





## 0.0.4 (2026-02-24)

**Note:** Version bump only for package @astropods/adapter-core





## 0.0.3 (2026-02-24)

**Note:** Version bump only for package @astropods/adapter-core
