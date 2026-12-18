---
title: Ports, Paths, and Data
lastUpdated: 2026-12-18
---

# Ports, Paths, and Data

| Item                              | Default or location                          | Exposure                                                              |
| --------------------------------- | -------------------------------------------- | --------------------------------------------------------------------- |
| Server (Web/API/WebSocket/health) | Container TCP `5190`; configurable host port | Direct HTTP entry point or external HTTPS proxy target                |
| MySQL host mapping in Compose     | TCP `13006`                                  | Mapped on the host by default; restrict access, never expose publicly |
| Node direct connection            | UDP `49152-49215`                            | Files, Git, and terminals; browser LAN sources only                   |
| Server persistent data            | `MAR_DATA_DIR`, default `./data`             | Skills in `skills/`; logs in `logs/`; protect and back up             |
| Node private config               | `--config` or `MAR_NODE_CONFIG`              | Includes Node ID and credentials after registration; protect the file |
| Node data                         | Config-adjacent directory or `dataDirectory` | SQLite at the data root; logs in `logs/`; private to service account  |
| Workspaces                        | Registered paths below `allowedRoots`        | Authorized access; direct transfer or Server relay                    |

Server and Node logs rotate daily or when a file reaches 100 MiB. They are kept for seven days. Services also write the logs to standard output.

Node data includes its SQLite database. External Agent credentials and native histories follow each Agent's configuration directories; MAR Agent model credentials configured in the product are stored by Server. Terminal text is transmitted live over an authorized direct connection or Server relay; Server does not retain it as a transcript.

Check paths and permissions as the Node service account. Linux systemd, Windows Task Scheduler, and macOS launchd may use a different home directory or `PATH` from your interactive shell, so an Agent or its history may not be available.

Node direct connections use UDP `49152-49215` by default. To change the range, set both `directTransfer.udpPortRangeBegin` and `directTransfer.udpPortRangeEnd` in the private Node JSON. Use ports in `1024..65535` and a range of no more than 256 ports. Each direct connection occupies one port until it closes. New connections can use the Server relay when all ports are busy. Multiple Nodes can share the default pool or use non-overlapping ranges; setting both values to the same port allows only one direct connection at a time. Restart Node and restrict the host firewall to the browser's actual LAN sources. Do not expose these ports publicly.
