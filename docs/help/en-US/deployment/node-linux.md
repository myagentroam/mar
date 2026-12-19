---
title: Run a Linux Node with systemd
lastUpdated: 2026-12-19
---

<a id="linux-node-and-systemd"></a>

# Run a Linux Node with systemd

First verify the foreground connection using [Install and register a Node](node-installation.md). Then configure systemd to start Node under a fixed, unprivileged service account.

Run `mar-node supervise --config <config-file>` from a systemd unit so remote upgrades can install, validate, and switch the managed Node child process. Set the working directory, environment, restart policy, and absolute executable paths explicitly; do not rely on an interactive shell profile.

For example, run the following as the Node service account, replacing `ubuntu` and `/home/ubuntu` with that account and its home directory. Generate the unit as that account, then use `sudo` only to install and start it. `mar-node install` also prepares the Web Fetch browser and may download it; see [browser preparation](node-installation.md#web-fetch-browser-preparation).

```bash
mkdir -p "$HOME/.config/myagentroam" "$HOME/.local/share/myagentroam" "$HOME/workspaces"
chmod 700 "$HOME/.config/myagentroam" "$HOME/.local/share/myagentroam"
chmod 600 "$HOME/.config/myagentroam/mar-node.json"
unit_file=$(mktemp)
mar-node install --config "$HOME/.config/myagentroam/mar-node.json" --output "$unit_file"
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

The example PATH includes the service account's `~/.local/bin`, matching the user-level npm prefix in the installation guide. If you use a different installation directory, adjust both the unit and diagnostic commands so that they check the same environment.

Ordinary Nodes, Agents, and terminals use the service account's OS permissions. The default unit does not set `ProtectSystem`, `ReadWritePaths`, `NoNewPrivileges`, or `PrivateTmp`, so it adds no restrictions on symlink targets, tool caches, or the system temporary directory; conversations retain their separate sandbox. Use an unprivileged account with write access to Node data, Workspaces, Agent configuration, and real symlink targets. Administrators can explicitly configure additional host isolation for their deployment. Supervisor runs as the same account and does not invoke sudo. After changing configuration or manually upgrading the npm package, regenerate and install the unit, then reload and restart it. For existing services, also inspect local drop-ins shown by `systemctl cat` for leftover restrictions; remote upgrades do not modify the unit automatically.

<a id="conversation-hosting"></a>

<a id="host-conversations-without-an-interactive-login"></a>

## Optional: enforce conversation memory limits without a login

**Hosting requires Bubblewrap, but memory controls are optional.** Without them, conversations still run in the sandbox and may use more memory than the template specifies. Hosting availability does not prove the limit is enforced.

To enforce the limit, the Node needs the cgroup v2 memory controller and the service account’s systemd user manager, even when the Node itself runs as a system service. Remote upgrades do not configure this for you.

On the Node host, run these checks as **the unprivileged account that runs the Node**. The 256 MiB limit applies only to a temporary test process, not to your templates:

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

Expect a Bubblewrap version, `active`, and `268435456` (bytes). If `bwrap` is missing, ask an administrator to install Bubblewrap. If you see `max`, a missing `memory.max`, or an unsupported option, have the administrator check that the cgroup v2 memory controller is available to user services and that systemd supports the options above.

If the user bus is unreachable or memory limits apply only while signed in, ask an administrator to follow these steps. Even if the checks pass while signed in, verify that user services can run after logout. Replace `ubuntu` and the service name with your actual values.

1. Check `loginctl show-user ubuntu -p Linger`. If the account is logged out and has no user record in loginctl, or you see `Linger=no`, confirm that the account’s user services may start at boot and continue after logout. Then run `sudo loginctl enable-linger ubuntu` and verify `Linger=yes`. This affects all user services for that account, not just the Node.
2. For the **system service** above, get the numeric UID with `id -u ubuntu`. Run `sudo systemctl edit myagentroam-node.service` and add the following, replacing both instances of `1000` with that UID. Preserve existing settings. Skip this step if the Node itself runs as a user service.

   ```ini
   [Unit]
   Wants=user@1000.service
   After=user@1000.service
   ```

   After saving, run `systemctl show myagentroam-node.service -p Wants -p After` and verify that both properties include the correct user service.

3. Repeat the checks above as the Node service account. Limits apply to newly started sandboxes, not to ones already running. Enable **Conversation hosting** in [Node details](../administration/nodes-workspaces.md), wait for the next check, and refresh to confirm availability. If [Chat Templates](../administration/conversation-templates.md) still shows no eligible Node, check Node ownership and management permissions.

## Verify startup and remote upgrades

Inspect `systemctl cat myagentroam-node.service` and `systemctl show myagentroam-node.service -p User -p ExecStart -p Environment`: verify the account, `supervise --config`, `HOME`, `PATH`, and write access to Node data, Workspaces, Agent configuration, and real symlink targets. Ensure old units or drop-ins do not impose unintended read-only mounts. Check required executables under that same account and environment; unused optional Agents and tools need not be installed. If discovery differs from an interactive shell, check the unit environment and sign-in configuration rather than switching to root.

Enable and start the unit, then verify logs, automatic reconnection after a service restart, Agent discovery, file access, and one terminal. A host reboot must return the same Node identity without a new registration token.

If a program runs in your login shell but the Node cannot find it, check `node --version` and `command -v npm mar-node` using the unit's account, `HOME`, and `PATH`. Check only the optional CLI tools you use. Correct the service environment and restart the service when safe. Don't run the Node as root to work around permission problems.

After updating Server, follow [Upgrade MyAgentRoam](upgrade.md) to push the highest published stable Node version that meets the business baseline and does not exceed the Server version. Versioned installations live under `dataDirectory/node-versions/<version>/`; do not put that directory in `ReadOnlyPaths` or pre-create it under another account. Remote upgrade does not run sudo or modify the systemd unit.
