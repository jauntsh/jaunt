#!/bin/bash
set -euo pipefail

JAUNT_API='https://api.jaunt.example'
JAUNT_RELEASE='https://artifacts.jaunt.example/jaunt-agent.tar.gz'
JAUNT_RELEASE_SHA256='REPLACE_WITH_THE_RELEASE_SHA256'
NODE_VERSION='v24.22.3'

case "$(uname -m)" in
  aarch64) node_arch=arm64 ;;
  x86_64) node_arch=x64 ;;
  *) exit 1 ;;
esac
node_archive="node-$NODE_VERSION-linux-$node_arch.tar.xz"
install -d -m 0755 /opt/jaunt /opt/jaunt-node
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
cd "$workdir"
curl --fail --silent --show-error --location -O "https://nodejs.org/dist/$NODE_VERSION/$node_archive"
curl --fail --silent --show-error --location -O "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
grep -F "  $node_archive" SHASUMS256.txt | sha256sum --check
tar -xJf "$node_archive" -C /opt/jaunt-node --strip-components=1
curl --fail --silent --show-error --location "$JAUNT_RELEASE" -o release.tar.gz
printf '%s  %s\n' "$JAUNT_RELEASE_SHA256" release.tar.gz | sha256sum --check
tar -xzf release.tar.gz -C /opt/jaunt
printf 'JAUNT_API=%s\nJAUNT_RUNTIME_DIR=/opt/jaunt/runtimes\n' "$JAUNT_API" >/etc/jaunt-agent.env
chmod 0600 /etc/jaunt-agent.env
cat >/etc/systemd/system/jaunt-agent.service <<'UNIT'
[Unit]
Description=Jaunt outbound host agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
EnvironmentFile=/etc/jaunt-agent.env
WorkingDirectory=/opt/jaunt
ExecStart=/opt/jaunt-node/bin/node /opt/jaunt/dist/main.js
CPUQuota=100%
MemoryMax=3500M
TasksMax=64

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now jaunt-agent
