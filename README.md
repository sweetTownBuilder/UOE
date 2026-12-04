# UOE — DSH 插件包

LegionOnto 本体工程的四个 DeepSeek Harness 组合包（bundle）。每个子目录都是一个可独立安装的插件包，声明了 `dsh.bundle.patch`，无外部依赖、无构建步骤。

| 目录 | 插件 | 作用 |
|---|---|---|
| `plugins/legiononto-analysis` | 本体需求分析 | 建模前的 CQ（能力问题）批量产出、范围边界、歧义清单 |
| `plugins/legiononto-modeling` | 本体建模 | 先要真实样本，再做数据形态分析、对象/关系/指标、抽取方案，四类整批走查定稿 |
| `plugins/legiononto-fill` | 本体抽取 | 继承建模样本，校验覆盖、设计方法、试抽，出结果卡决定是否跑全量 |
| `plugins/legiononto-update` | 本体升级 | 增量升级与自进化：信号、建议、影响评估、受控提交与回滚 |

这四个子目录同时也是独立的 npm 包：`@uoe/legiononto-analysis`、`@uoe/legiononto-modeling`、`@uoe/legiononto-fill`、`@uoe/legiononto-update`。插件页、设置页和日志里显示的就是这几个包名；卡片标题取 `locale/<语言>.json` 的 `meta.title`。

> 标签 `v1.0.0` 用的是旧名 `@local/*`，已废弃。从 `v2.0.0` 起统一为 `@uoe/*`，两者同时安装会因为行 id 相同而冲突，装新的之前先卸载旧的。

## 安装（同事操作）

1. 打开 DeepSeek Harness 侧栏 **插件** → **添加插件**。
2. 粘贴下表对应的一行，点 **安装**；装完点 **立即启用**。
3. 启用后建议新开一个会话，工具与提示词才会完整生效。

| 插件 | 粘贴这一行 |
|---|---|
| 本体需求分析 | `git+https://github.com/sweetTownBuilder/UOE.git#v2.0.1&path:/plugins/legiononto-analysis` |
| 本体建模 | `git+https://github.com/sweetTownBuilder/UOE.git#v2.0.1&path:/plugins/legiononto-modeling` |
| 本体抽取 | `git+https://github.com/sweetTownBuilder/UOE.git#v2.0.1&path:/plugins/legiononto-fill` |
| 本体升级 | `git+https://github.com/sweetTownBuilder/UOE.git#v2.0.1&path:/plugins/legiononto-update` |

`#v2.0.1` 固定到这个版本，仓库后续改动不会影响已安装的人；要升级就换新的 tag 重新粘贴。

## 前置条件

- **Desktop 版**：应用自带包管理器，一般无需另装 pnpm。
- **CLI / npm 安装的 Web 版**：需要 `pnpm` 在 `PATH` 中，或在插件配置里指定 `pnpmCommand`。
- 仓库是公开的，同事无需任何 GitHub 账号或凭据即可拉取；私有仓库则每人还要配好 Git 凭据。
- 包内没有 `engines.dsh` 声明，因此不会被 DSH 版本兼容检查拦下；跨 DSH 大版本使用时自行验证。
- 若公司网络访问 GitHub 不稳，把安装源换成可用代理，或先 `git clone` 到本地再用本地目录安装。

## 安装后状态

- 插件状态写在当前工作区的 `.legiononto/<域名>.pack.json`，随工作区走，不写全局目录。
- 安装会写入对方 profile 的依赖与组合包列表，影响该 profile 的全部会话。

## 发布新版本

```sh
git tag v2.0.2 && git push origin v2.0.2
```

然后把上面的 `#v2.0.1` 换成新 tag 发给同事。DSH 插件页对 Git 安装的包不提供“版本”区块，升级方式就是换 spec 重装（或卸载后重装）。
