# UOE

LegionOnto 本体工程的 DeepSeek Harness 组合包（bundle）集合。四个插件均可独立安装，各自声明 `dsh.bundle.patch`，无外部运行时依赖，无构建步骤。

## 插件

| 目录 | 包名 | 名称 | 能力 |
|---|---|---|---|
| `plugins/legiononto-analysis` | `@uoe/legiononto-analysis` | 本体需求分析 | 建模前的 CQ（能力问题）批量产出、范围边界与歧义清单 |
| `plugins/legiononto-modeling` | `@uoe/legiononto-modeling` | 本体建模 | 真实样本驱动：数据形态分析、对象/关系/指标、抽取方案，四类整批走查定稿 |
| `plugins/legiononto-fill` | `@uoe/legiononto-fill` | 本体抽取 | 继承建模样本，覆盖校验、方法设计、试抽，结果卡决定全量与固化 |
| `plugins/legiononto-update` | `@uoe/legiononto-update` | 本体升级 | 已定稿本体的增量升级：信号、建议、影响评估、受控提交与回滚 |

插件页、设置页与日志展示的包名为上表 `包名` 列；卡片标题取自 `locale/<语言>.json` 的 `meta.title`。

## 安装

1. 打开 DeepSeek Harness 侧栏 **插件** → **添加插件**。
2. 粘贴下表中的安装地址，执行 **安装**。
3. 安装完成后启用组合包，并新建会话，使工具与提示词完成装配。

| 名称 | 安装地址 |
|---|---|
| 本体需求分析 | `git+https://github.com/sweetTownBuilder/UOE.git#v2.0.2&path:/plugins/legiononto-analysis` |
| 本体建模 | `git+https://github.com/sweetTownBuilder/UOE.git#v2.0.2&path:/plugins/legiononto-modeling` |
| 本体抽取 | `git+https://github.com/sweetTownBuilder/UOE.git#v2.0.2&path:/plugins/legiononto-fill` |
| 本体升级 | `git+https://github.com/sweetTownBuilder/UOE.git#v2.0.2&path:/plugins/legiononto-update` |

`&path:` 指定仓库内的子目录，格式与 DSH 插件市场的 Git 来源一致（`git+<url>.git#<commit>&path:/<dir>`）。地址中的 `#v2.0.2` 为固定版本，仓库后续提交不影响已安装环境。

## 环境要求

| 环境 | 要求 |
|---|---|
| Desktop | 内置包管理器，无需单独安装 pnpm |
| CLI / npm 安装的 Web 版 | `pnpm` 位于 `PATH`，或配置 `pnpmCommand` |
| 仓库访问 | 公开仓库，无需账号或凭据；私有化部署时需配置 Git 凭据 |
| DSH 版本 | 未声明 `engines.dsh`，不设版本门槛，跨大版本使用前需自行验证 |

网络受限环境下，`git ls-remote` 可能卡住或报 `UND_ERR_CONNECT_TIMEOUT`、`Failure when receiving data from the peer`。此时可让 git 仅对本组织改用 SSH 传输，安装地址与仓库记录的 URL 不变：

```sh
git config --global url."git@github.com:sweetTownBuilder/".insteadOf "https://github.com/sweetTownBuilder/"
```

前提是本机已配置可访问该仓库的 SSH 密钥。另一种方式是先克隆仓库，再以本地目录安装。

## 运行数据

- 插件状态写入当前工作区 `.legiononto/<域名>.pack.json`，不写入全局目录。
- 安装会写入 profile 的依赖与组合包列表，对该 profile 的全部会话生效。

## 发布新版本

```sh
git tag v2.0.3 && git push origin v2.0.3
```

发布以替换标签的方式分发：更新安装地址中的版本标识后重新安装。DSH 插件页对 Git 来源的组合包不提供版本区块，升级通过重新安装完成。

## 版本标签

当前版本 `v2.0.2`。历史标签 `v1.0.0`、`v2.0.0` 使用旧包名 `@local/*`，已删除；旧包名与新包名的行 id 相同，不可并存。
