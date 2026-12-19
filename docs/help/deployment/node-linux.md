---
title: 在 Linux 上用 systemd 启动节点
lastUpdated: 2026-12-19
---

<a id="linux-node-与-systemd"></a>

# 在 Linux 上用 systemd 启动节点

先按[安装并注册节点](node-installation.md)完成前台连接验证，再用固定的非 root 服务账号配置 systemd 自启动。

## 步骤

以下示例使用 `ubuntu` 作为服务账号。执行前替换为实际账号、主目录和工作区路径：

```bash
mkdir -p "$HOME/.config/myagentroam" "$HOME/.local/share/myagentroam" "$HOME/workspaces"
chmod 700 "$HOME/.config/myagentroam" "$HOME/.local/share/myagentroam"
chmod 600 "$HOME/.config/myagentroam/mar-node.json"
```

先由 `ubuntu` 用户生成 unit 临时文件，再由 root 安装。`mar-node install` 还会准备 Web Fetch 浏览器，可能需要网络下载，见[浏览器准备](node-installation.md#web-fetch-浏览器准备)。`node_bin_dir` 必须在服务账号环境中取得；unit 显式设置 `HOME`、`PATH` 并关闭 systemd 的登录环境覆盖，避免服务进程回落到系统默认 PATH 而无法发现用户级 npm 安装的 Agent CLI：

```bash
unit_file=$(mktemp)
mar-node install \
  --config "$HOME/.config/myagentroam/mar-node.json" \
  --output "$unit_file"
node_bin_dir=$(dirname "$(command -v node)")
sed -i \
  -e 's|^User=mar-node$|User=ubuntu|' \
  -e '/^User=ubuntu$/a SetLoginEnvironment=false' \
  -e '/^ExecStart=/i Environment=HOME=/home/ubuntu' \
  -e "/^ExecStart=/i Environment=PATH=${node_bin_dir}:/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin" \
  "$unit_file"
sudo install -o root -g root -m 0644 "$unit_file" /etc/systemd/system/myagentroam-node.service
rm -f "$unit_file"
sudo systemctl daemon-reload
sudo systemctl enable --now myagentroam-node.service
sudo systemctl status myagentroam-node.service --no-pager
sudo journalctl -u myagentroam-node.service -f
```

示例 PATH 包含服务账号的 `~/.local/bin`，与安装页的用户级 npm 前缀一致。如果使用其他安装目录，请同时调整 unit 和下方诊断命令，确保验证的是同一环境。

`mar-node install` 只生成以 `mar-node supervise` 为入口的 unit；`systemctl enable --now` 才注册并启动服务。普通节点、Agent 和终端使用服务账号本身的系统权限，默认 unit 不设置 `ProtectSystem`、`ReadWritePaths`、`NoNewPrivileges` 或 `PrivateTmp`，不额外限制软链接目标、工具缓存和系统临时目录；对话仍使用独立沙箱。请使用非 root 账号，并确保其能写入节点数据目录、工作区、Agent 配置及软链接的真实目标；需要额外主机隔离时由管理员按用途显式配置。Supervisor 与节点使用同一账号，Supervisor 不会调用 sudo。修改配置或手工升级 npm 包后，重新生成/安装 unit，再执行 `daemon-reload` 和 `restart`。旧服务需要同时检查 `systemctl cat` 显示的本地 drop-in，避免遗留限制继续生效；远程升级不会自动修改 unit。

<a id="conversation-hosting"></a>

<a id="让节点在无人登录时也能托管对话"></a>

## 可选：无人登录时也限制对话内存

**托管对话必须能运行 Bubblewrap，但不要求节点支持内存限制。** 如果节点不支持限额，对话仍在沙箱内运行，但可能使用超过模板上限的内存。节点显示托管可用不代表限额已生效。

要执行模板内存上限，需要 cgroup v2 内存控制器和服务账号的用户级 systemd。即使节点由系统服务启动，这个账号的用户服务管理器也必须可用。远程升级不会代为配置。

先在节点主机上用**实际运行节点的非 root 账号**检查。以下命令仅对临时测试进程设置 256 MiB 上限，不修改模板：

```bash
uid=$(id -u)
export XDG_RUNTIME_DIR="/run/user/$uid"
/usr/bin/bwrap --version
systemctl --user is-active default.target
/usr/bin/systemd-run --user --scope --quiet --collect --expand-environment=no \
  --property=MemoryMax=256M -- /bin/sh -ec '
    group=$(cut -d: -f3 /proc/self/cgroup)
    cat "/sys/fs/cgroup$group/memory.max"
  '
```

应看到 Bubblewrap 版本、`active` 和 `268435456`（字节）。如果找不到 `bwrap`，请管理员安装 Bubblewrap。若输出 `max`、缺少 `memory.max` 或不支持命令选项，请管理员检查 cgroup v2 内存控制器在用户服务下是否可用，以及 systemd 版本是否支持上述选项。

如果无法连接用户总线，或内存上限只在登录期间生效，请管理员按以下步骤配置。即使登录时检查通过，也要确认注销后用户服务仍能运行。示例中的 `ubuntu` 和服务名须替换为实际值。

1. 检查 `loginctl show-user ubuntu -p Linger`。若账号未登录且查不到用户状态，或显示 `Linger=no`，先确认允许该账号的用户服务在开机时启动、注销后继续运行，再执行 `sudo loginctl enable-linger ubuntu`。这会影响该账号的所有用户服务，不仅是节点。确认显示 `Linger=yes`。
2. 对上文的**系统级**节点服务，运行 `id -u ubuntu` 获取数字 UID。用 `sudo systemctl edit myagentroam-node.service` 添加以下内容，将两处 `1000` 替换为该 UID，保留已有配置。若节点本身是用户级服务，跳过这一步。

   ```ini
   [Unit]
   Wants=user@1000.service
   After=user@1000.service
   ```

   保存后用 `systemctl show myagentroam-node.service -p Wants -p After` 确认两项都包含对应的用户服务。

3. 用节点服务账号重新执行上面的检查。限额在新启动的沙箱中生效，已运行的沙箱不会自动调整。在[节点详情](../administration/nodes-workspaces.md)启用「对话承载」后，等待下一次探测并刷新，确认托管可用。若[对话模板](../administration/conversation-templates.md)仍提示没有可用节点，再核对节点归属和管理权限。

## 自启动与远程升级验收

不要只检查进程在线；先用当前 Server 版本查询 Registry：

<ServerVersionCommand action="registry" />

再按以下命令核对实际自启动入口和服务账号环境：

```bash
node_bin_dir=$(dirname "$(command -v node)")
sudo systemctl cat myagentroam-node.service
sudo systemctl show myagentroam-node.service -p User -p ExecStart -p Environment
sudo -u ubuntu env HOME=/home/ubuntu PATH="${node_bin_dir}:/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin" \
  node --version
```

验收结果必须同时满足：

- `ExecStart` 包含 `supervise --config`，不能仍是 `run --config`；
- `User` 是拥有节点配置、Agent 登录状态和工作区权限的账号；
- 服务账号能写入节点 `dataDirectory`、工作区、Agent 配置目录及软链接的真实目标，旧 unit 或 drop-in 未残留非预期的只读挂载限制；
- 服务账号能在 unit 的 `HOME`、`PATH` 下执行 `node`、`npm` 并使用该账号的 npm 配置查询精确版本；
- 服务账号能在同一环境解析并执行所使用的 `mar-node`、`opencode`、`codex`、`claude`；不使用的 Agent 可忽略；
- 需要 npm 类型 MCP 时能解析 `npx`，需要 Git 工作区/技能源时能解析 `git`，需要 Python 工具时能解析 `python3`/`python` 与 `pip3`/`pip`；
- `sudo systemctl restart myagentroam-node.service` 后节点自动重连，节点详情不显示“需手工启用 Supervisor”。

例如，按服务账号环境检查 CLI：

```bash
sudo -u ubuntu env HOME=/home/ubuntu PATH="${node_bin_dir}:/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin" \
  sh -c 'command -v node npm mar-node; command -v npx git python3 python pip3 pip; opencode --version; codex --version; claude --version'
```

上面的按需命令允许按实际用途缺失；命令返回非零时应逐项运行，不要把未安装的可选 Agent 与工具误判为节点故障。如果工具在交互 Shell 可执行、节点详情仍显示“未发现”，先执行 `sudo systemctl restart myagentroam-node.service`，再检查 `systemctl cat` 中是否保留独立的 `Environment=HOME=...`、`Environment=PATH=...` 和 `SetLoginEnvironment=false`。不要只依据 `systemctl show` 的配置值判断，必须以节点详情上报的 Agent 与工具环境为准。

随后可先更新 Server，再按[升级 MyAgentRoam](upgrade.md)从管理页向旧版节点推送已发布且符合业务基线、不超过 Server 版本的最高稳定版本。安装目录位于 `dataDirectory/node-versions/<版本>/`；不要把该目录加入 `ReadOnlyPaths`，也不要由其他账号预创建。管理端推送不会执行 sudo，不会修改 systemd unit，也不会自动升级到高于 Server 的版本。

**成功标志：** `systemctl status` 为 running，节点页在线，重启服务后自动重连，详情显示已启用 Supervisor 升级能力。

失败时不要改用 root 来绕过 Agent 问题。检查 unit 中的 `User`、`HOME`、`PATH`、配置权限、工作区权限以及该账号的 Agent 登录状态。
