# capy-worker

[English](README.md) · **简体中文**

[Capy](https://capy.ciranda.dev) 的 Pear-end：每个 Capy 应用在电脑和手机上运行的 Bare worker。

[![状态：测试版](https://img.shields.io/badge/status-beta-orange)](#状态)
[![许可证：AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](#许可证)
[![运行时：Bare](https://img.shields.io/badge/runtime-Bare-lightgrey)](https://github.com/holepunchto/bare)

## 这是什么

Capy 按照 Pear 的方式拆分：一个 **Pear-end**（点对点逻辑、规则和存储，运行在 Bare worker 中），以及每个平台各自的 **界面**，界面通过一条 IPC 管道与它通信（Pear 文档：“Runtime and languages → One codebase, many platforms: the Pear-end pattern”、“One core, many platforms”、“Workers”）。这个包就是 Pear-end：房间、通话、文件、设备、更新器和设备端 AI。它遵循 Holepunch 的 [hello-pear-worker](https://github.com/holepunchto/hello-pear-worker) 中的“Shared Cross-Platform Backend”做法：后端单独放在一个模块里，每个应用的 `workers/main.js` 只需 require 它，就像 hello-pear-react-native 的 `workers/main.js` 就是 `require('hello-pear-worker')` 一样。

- [capy](https://github.com/ciranda-dev/capy)（Electron）用 `PearRuntime.run(path, [six args])` 启动它的 `workers/main.js`、`workers/qvac.js` 和 `workers/pdf.js`，这三个文件分别是 `require('capy-worker')`、`require('capy-worker/qvac')` 和 `require('capy-worker/pdf')`。
- [capy-mobile](https://github.com/ciranda-dev/capy-mobile)（React Native）用 `bare-pack` 打包同样的文件，并把它们作为 worklet 启动。
- [capy-watch](https://github.com/ciranda-dev/capy-watch) 使用它的模块来实现协议：关联手表、房间的传输协议及其消息。

worker 中的任何内容都不需要按平台改动。`isBareKit`（`workers/lib/runtime.js`，基于 `which-runtime`）决定手机上有哪些不同之处，而这个包自己的 `imports` 映射会让它的 `require('pear-runtime')` 在 iOS、Android 和模拟器上解析为 `pear-mobile`（Bare 从包含发起 require 的文件的那个 package.json 中解析 `imports`，所以无论这个包安装在哪里，起作用的都是这里的映射；Pear 文档：“Pear Mobile OTA → Two entry points, one package”）。

## 安装

它没有发布到 npm。应用依赖的是这个仓库的某个标签：

```json
"capy-worker": "github:ciranda-dev/capy-worker#v1.4.3"
```

## 快速开始

应用的 `workers/main.js` 只有一行，宿主以 `/workers/main.js` 启动该文件：

```js
require('capy-worker')
```

API、接口约定和内部实现见[英文版 README](README.md)。

## 整体结构

| 仓库                                                                    | 这是什么                                                             |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [capy](https://github.com/ciranda-dev/capy)                             | 适用于 macOS、Windows 和 Linux 的桌面应用（Electron）                |
| [capy-mobile](https://github.com/ciranda-dev/capy-mobile)               | 适用于 iPhone 和 Android 的手机应用（Expo、React Native）            |
| [capy-watch](https://github.com/ciranda-dev/capy-watch)                 | Apple Watch 应用，基于 Bare                                          |
| **capy-worker**（本仓库）                                               | 每个应用都运行的 Pear-end：房间、通话、文件、设备和设备端 AI         |
| [capy-watch-gateway](https://github.com/ciranda-dev/capy-watch-gateway) | 通过 HTTP 将手表接入点对点网络的中继，不做任何托管                   |
| [capy-kit](https://github.com/ciranda-dev/capy-kit)                     | 公司自有的 Capy 服务器：盲中继、盲节点、引导节点、手表网关和推送网关 |

Capy Enterprise（面向公司的组织、角色、席位和许可证）是 capy-worker 的商业扩展，由 Ciranda 开发：[capy.ciranda.dev/enterprise](https://capy.ciranda.dev/enterprise)。

## 开发

```sh
npm install
npm test          # brittle: Node with coverage, then Bare
npm run lint      # prettier --check . && lunte
npm run format
npm run build:db  # regenerate spec/ after changing schema.js
```

CI（`.github/workflows/integrate.yml`，即 Holepunch 的模块 CI）会在每次推送到 `main` 以及每个拉取请求时在 Linux 上运行：Security（`npm audit --omit=dev --audit-level=high`）、Lint 和 Test（先运行 `test:node`，再运行 `.github/scripts/coverage.js`，除非 `workers/lib/` 中每个文件的语句、分支、函数和行覆盖率都达到 100%，否则它会失败，最后运行 `test:bare`）。

如果桌面应用就在旁边（`../capy`），可以把当前检出的代码安装到那里，覆盖固定的标签：

```sh
cd ../capy && npm install --no-save ../capy-worker
```

应用的 `.npmrc` 设置了 `install-links=true`，因此 npm 会把这个包复制到应用的 `node_modules` 中，并提升它的依赖，结构与 git 依赖相同（打包的内容就是用户拿到的内容）。每次改动后都要重新运行一次。绝不要把它链接到应用中（`npm link`、`--install-links=false`）：否则 npm 会从应用的依赖树中去掉这个包的依赖，打包出来的应用就会缺少它们。手机构建在每次改动后都要重新打包它（在 capy-mobile 中运行 `npm run bundle:bare`）：过期的打包文件会悄无声息地出错。

一次发布就是这里的一个标签（`vX.Y.Z` 或 `vX.Y.Z-rc.N`），应用随后固定使用该标签。[CONTRIBUTING.md](CONTRIBUTING.md) 说明了如何提交改动。

## 状态

测试版。各个 Capy 应用固定使用它们测试时所用的标签。

## 帮助

如需帮助或有疑问，请发邮件至 support@ciranda.dev。如果发现缺陷或有想法，请提交 [issue](https://github.com/ciranda-dev/capy-worker/issues)。安全问题请见 [SECURITY.md](SECURITY.md)；隐私问题请发邮件至 privacy@ciranda.dev；有关 Capy Enterprise、许可证或报价，请发邮件至 hello@ciranda.dev。

## 许可证

[AGPL-3.0-only](LICENSE)。第三方代码保留其原有许可证：[NOTICE](NOTICE) 列出了这个包中哪些内容来自他人并仍受其许可证约束：worker 的结构来自 Holepunch 的 hello-pear-worker，AI worker 的结构来自 hello-pear-qvac-tui（Apache License 2.0），二维码编码器参照 Project Nayuki 的实现（MIT），以及 BIP-39 单词表（MIT）。它的依赖项的许可证收录在应用的 THIRD-PARTY-NOTICES.txt 中（由应用的 `scripts/notices.js` 生成）。Capy 和 Myna 的名称和徽标归 Ciranda 所有（[TRADEMARKS.md](TRADEMARKS.md)）：分支项目必须使用自己的名称和徽标。贡献内容按 [CLA](CLA.md) 接受。

Capy Enterprise 可通过 Ciranda 的商业许可证获得：https://capy.ciranda.dev/enterprise
