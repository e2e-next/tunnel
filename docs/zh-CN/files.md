# 文件放在哪里

📖 [English](../files.md)

tunnel 拥有四类文件，你磁盘上别的东西它一概不碰：**config**（`config.json`）、
**state**（`requests.jsonl`，以及后台起过服务之后的 `tunnel.pid` 和
`tunnel.log`）、**data**（`recordings/`）和 **CA**（`ca.pem`、`ca-key.pem`）。

前三类放在哪里，和 git 选配置的方式一样：先显式指定，再看项目，最后才是你。

1. `tunnel serve` 的 `--config-dir`，或者 `TUNNEL_CONFIG_DIR`
2. 从服务启动的位置向上找到的最近一个 `.tunnel/` —— `tunnel init` 给你所在的
   项目建一个
3. 都没有就用用户级目录

前两种情况下三类目录都落在那一个目录里，这正是项目的 `.tunnel/` 删起来是一件
事的原因。在用户级它们按各平台的习惯分开放：

| | macOS 与 Linux | Windows |
| --- | --- | --- |
| config | `~/.config/tunnel/`（`$XDG_CONFIG_HOME`） | `%APPDATA%\tunnel` |
| state | `~/.local/state/tunnel/`（`$XDG_STATE_HOME`） | `%LOCALAPPDATA%\tunnel` |
| data | `~/.local/share/tunnel/`（`$XDG_DATA_HOME`） | `%LOCALAPPDATA%\tunnel` |

macOS 上用 `~/.config` 而不是 `~/Library/Application Support` 是有意的：后者是
带 bundle identifier 的图形应用的惯例，而命令行工具 —— git 和 gh 都在其中 ——
在 macOS 上也和在 Linux 上一样住在 `~/.config`。把 config 和 state 分开，
才能清掉 state 目录而不丢掉你的规则。

CA 跟着电脑走，不跟着项目走：`tunnel serve` 的 `--ca-dir`（库里是 `caDir`），
或者 `TUNNEL_CA_DIR`，都没有就是上表里用户级的 config 目录，不管另外三类放在哪。
设备信过一次，就信这台电脑上起的每一个 tunnel，项目的 `.tunnel/` 里也不再放私钥。
旧版 tunnel 留在项目 `.tunnel/` 里的 CA，会在这台电脑还没有 CA 时被接管过来；
细节见 [CA 证书](devices.md#ca-证书)。

`tunnel serve` 的 `--data-dir DIR`（库里是 `dataDir`）只把 data 挪走，另外两类
放哪儿不变：几个服务各有自己的 `--config-dir`、共用一个 `--data-dir`，回放的就是
同一份录制。每个 session 目录里有一个 `.changed` 文件，每次写入都会重写它。服务读
过一个 session 就留着不再读，靠这个文件才知道别的服务在那里录了、导入了或删了
什么。

服务开的实例（见[几台设备同时测](record-replay.md#几台设备同时测)）把它的
`config.json` 放在服务 config 目录下的 `instances/<name>/`，`requests.jsonl` 放在
服务 state 目录下的 `instances/<name>/`，在项目的 `.tunnel/` 里这两个是同一个目
录；它的 data 和 CA 用服务的。服务 config 目录里的 `instances.json` 按名字记着每个
实例的两个端口，让它们在重启后不变；`tunnel instances rm NAME` 删掉一个实例的文件
和它在那里的一行。

服务启动时会把四类目录都记进日志，`tunnel ls` 的第一行会打印它们，
`GET /__admin__/health` 也会报。

> ⚠️ 录制和透传的响应都是原样留下的，所以这些文件里经常有真实的主机名、
> 认证头、会话 cookie，以及你指向的那个后端上的用户数据。别让它们进版本库，
> 也别进 bug 报告。`tunnel init` 建出来的每个 `.tunnel/` 都会忽略自己：
> 里面有一个内容为 `*` 的 `.gitignore`。
