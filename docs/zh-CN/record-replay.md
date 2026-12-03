# 录一次，在 CI 里回放

📖 [English](../record-replay.md)

录制是全局开关，不是一种响应模式：开着的时候，每一次透传到真实服务器的调用都会
在 data 目录里写成一个独立文件。Mock 出来的回答已经写在产生它的规则里了，
没解密的隧道也没有什么可留的。

```bash
# 1. 在你的机器上，设备驱动着 app
tunnel record start --session acct_a
tunnel record stop
tunnel recordings ls --host api.example.com
tunnel recordings show 17

# 2. 放进客户端仓库
tunnel recordings export -o tests/mocks/recordings --session acct_a

# 3. 在 CI 里，没有设备也没有后端
tunnel serve --background
tunnel recordings import tests/mocks/recordings --replace
tunnel mode replay --session acct_a    # 用 acct_a 的录制作答
tunnel apply tests/mocks/scenarios/empty_feed.json --replace
#    …跑测试用例…
tunnel wait POST api.example.com/v5/pay --timeout 30
tunnel requests --unmatched
tunnel stop
```

一次调用被存成
`recordings/<session>/<host>/<METHOD>/<path>/<seq>.json`，所以这个目录本身就是
索引，同一个端点调两次两个回答都留着。session 把一个测试账号、或者一个批次，
和另一个分开：`record start --session acct_a` 先把当前 session 切过去再开录，
这样随后起的回放读到的就是刚录的这批；不给这个开关，调用就落进已经在用的那个
session。在 CI 里，把整轮跑动从一个批次挪到另一个的是 `tunnel session acct_a`，
或者上面那个 `--session`。散落在 session 目录之外的 `.json` 没有点名任何
session，所以 `import` 把它归进当前 session。`export` 写出来的就是 `import`
读进去的；导出时 header 的值默认隐去，除非给 `--raw`，而服务端自己留的那一份是
原文，因为录制存在就是为了回放。提交前请审一遍：这些是真实后端的真实响应。

## 后台运行

```bash
tunnel serve --background --admin-port 8000 --proxy-port 8890
tunnel status                       # pid、端口、CA、各个目录、当前 session
tunnel stop                         # SIGTERM，等它退出，清掉记录
```

子进程是脱离终端的 —— 新起一个 session，不是 fork —— 它本来要打印的一切都进
state 目录的 `tunnel.log`，所以某个端口没绑上，事后也还读得到。旁边的
`tunnel.pid` 存着它的 pid 和两个端口；不带 `--base` 也没有 `TUNNEL_BASE` 的命令
会从那里读管理口，所以后台起在别的端口上，也不用每条命令都传 `--base`。

## 几台设备同时测

服务的规则、脚本状态、请求日志和故障都只属于它自己，所以并排测的几台设备各要一个
它的实例：按名字要的一个完整的 tunnel，有自己的两个端口、规则、状态和请求日志，和
服务在同一个进程里。

```bash
tunnel serve --background
tunnel mode replay --session acct_a
tunnel recordings import tests/mocks/recordings --replace
tunnel instances add phone-1
tunnel instances add phone-2
tunnel instances
#    phone-1  admin http://127.0.0.1:53104  proxy 0.0.0.0:53103
#    phone-2  admin http://127.0.0.1:53106  proxy 0.0.0.0:53105
#    …每台设备的代理设成它那个实例的端口，它的测试用例调它的 admin 地址…
tunnel stop
```

- **服务的一份拷贝。** 实例创建时带着服务那一刻的设置和规则，录制是关的。再要一次，
  拿到的就是已有的那个，端口不变，内容也是上次留下的样子。`tunnel instances add
  NAME --sync` 让它重新和服务一样：它自己加的规则没了，脚本状态和回放计数清掉，请
  求日志不动。测试用库设的函数规则是那个进程里的代码，只属于服务：新建实例和
  `--sync` 都不抄它们。
- **CA 和录制。** 每个实例都用服务的 CA 签名，所以设备信任它，连哪个实例都行；
  `tunnel ca reset` 对所有实例同时生效。实例回放的是服务的录制，在服务的数据目录
  里。要避免的是两个实例同时往同一个 session 录：文件按各自的请求序号命名，一个会
  覆盖另一个的。
- **地址。** 实例的 admin API 就是这一页讲的那套，在它自己的端口上：命令用
  `--instance NAME`，或者 `--base` 加它的 admin 地址找到它，MCP 工具用 `instance`
  参数。`POST /__admin__/instances` 不管是新建还是找到，都回答实例的两个地址，所以
  测试每次开始时要一下自己设备的那个，不用自己记。脚本不需要地址：
  `ctx.requests()` 读的就是它所在实例的日志。
- **重启。** 服务把每个实例的两个端口记在它 config 目录的 `instances.json` 里，启
  动时把每个实例在原端口上起起来，所以设备的代理设置在服务重启后仍然有效；原端口
  这期间被别的程序占了，就换一个，日志里有一行 warning。`tunnel stop` 连同实例一起
  停；`tunnel instances rm NAME` 停掉一个并删掉它的文件。
- **名字。** 字母、数字、点、短横和下划线，和 session 名一样。实例是一个目录，所以
  只和已有名字差大小写的会被拒绝。实例不能再开实例。

各起一个服务、各用自己的 `--config-dir`、共用一个 `--data-dir` 的做法照旧可以用；
实例省掉的是逐个设置和逐个停掉。
