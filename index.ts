import * as pulumi from "@pulumi/pulumi";
import * as hcloud from "@pulumi/hcloud";
import * as tls from "@pulumi/tls";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const config = new pulumi.Config();
const location = config.get("location") || "hel1"; // Helsinki, Finland
const serverType = config.get("serverType") || "cx43"; // 8 vCPU, 16 GB RAM, 160 GB NVMe

// SSH access: restrict to known IPs or allow all.
// Configure with: pulumi config set --path 'sshAllowedIps[0]' '1.2.3.4/32'
const sshAllowedIps = config.getObject<string[]>("sshAllowedIps") || [
    "0.0.0.0/0",
    "::/0",
];

// ---------------------------------------------------------------------------
// SSH Key (auto-generated ED25519 keypair)
// ---------------------------------------------------------------------------
const sshKeypair = new tls.PrivateKey("mercato-ssh-keypair", {
    algorithm: "ED25519",
});

const sshKey = new hcloud.SshKey("mercato-ssh-key", {
    publicKey: sshKeypair.publicKeyOpenssh,
});

// ---------------------------------------------------------------------------
// Private Network
// ---------------------------------------------------------------------------
const network = new hcloud.Network("mercato-network", {
    ipRange: "10.10.0.0/16",
});

const subnet = new hcloud.NetworkSubnet("mercato-subnet", {
    networkId: network.id.apply((id) => parseInt(id)),
    type: "cloud",
    networkZone: "eu-central",
    ipRange: "10.10.1.0/24",
});

// ---------------------------------------------------------------------------
// Cloud-init: Docker + Open Mercato production stack
// ---------------------------------------------------------------------------
const cloudInit = `#cloud-config
package_update: true
package_upgrade: true
packages:
  - curl
  - jq
  - git
  - unattended-upgrades
  - fail2ban
  - ufw

runcmd:
  # Firewall (UFW) — allow SSH, HTTP, HTTPS only
  - ufw default deny incoming
  - ufw default allow outgoing
  - ufw allow 22/tcp
  - ufw allow 80/tcp
  - ufw allow 443/tcp
  - ufw --force enable

  # Fail2ban for SSH brute-force protection
  - |
    cat > /etc/fail2ban/jail.local << 'EOF'
    [sshd]
    enabled = true
    port = ssh
    filter = sshd
    maxretry = 5
    bantime = 3600
    findtime = 600
    EOF
  - systemctl enable fail2ban
  - systemctl restart fail2ban

  # Create data directories for Open Mercato
  - mkdir -p /opt/mercato/data/postgres
  - mkdir -p /opt/mercato/data/redis
  - mkdir -p /opt/mercato/data/meilisearch
  - mkdir -p /opt/mercato/data/attachments
  - mkdir -p /opt/mercato/backups

  # Install Docker
  - curl -fsSL https://get.docker.com | sh
  - systemctl enable docker
  - systemctl start docker

  # Install Docker Compose v2 plugin
  - mkdir -p /usr/local/lib/docker/cli-plugins
  - curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-x86_64" -o /usr/local/lib/docker/cli-plugins/docker-compose
  - chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

  # Create mercato user for running the app
  - useradd -m -s /bin/bash -G docker mercato

  # Install Coolify (self-hosted PaaS with Traefik, git-push deploys)
  # Access at http://<server-ip>:8000 after installation
  - curl -fsSL https://cdn.coollabs.io/coolify/install.sh | bash

  # Open Coolify UI port in UFW
  - ufw allow 8000/tcp

  # Setup daily PostgreSQL backup cron
  - |
    cat > /etc/cron.d/mercato-backup << 'EOF'
    0 3 * * * root docker exec mercato-postgres-local pg_dump -U postgres mercato-saas | gzip > /opt/mercato/backups/db-$(date +\\%Y\\%m\\%d-\\%H\\%M).sql.gz && find /opt/mercato/backups -name "db-*.sql.gz" -mtime +30 -delete
    EOF
  - chmod 644 /etc/cron.d/mercato-backup

  # Signal that provisioning is complete
  - touch /opt/mercato/.provisioned
`;

// ---------------------------------------------------------------------------
// Server: CX42 (8 vCPU, 16 GB RAM, 160 GB NVMe) in Helsinki
// ---------------------------------------------------------------------------
const server = new hcloud.Server(
    "mercato-server",
    {
        serverType: serverType,
        location: location,
        image: "ubuntu-24.04",
        sshKeys: [sshKey.id],
        userData: cloudInit,
        backups: true,
        deleteProtection: true,
        rebuildProtection: true,
        labels: {
            project: "mercato-saas",
            environment: "production",
        },
        networks: [
            {
                subnetId: subnet.id,
                ip: "10.10.1.10",
            },
        ],
    },
    {
        dependsOn: [subnet],
        ignoreChanges: ["userData"],
    },
);

// ---------------------------------------------------------------------------
// Firewall: SSH + HTTP + HTTPS
// ---------------------------------------------------------------------------
const firewall = new hcloud.Firewall("mercato-firewall", {
    rules: [
        {
            direction: "in",
            protocol: "tcp",
            port: "22",
            sourceIps: sshAllowedIps,
            description: "SSH access",
        },
        {
            direction: "in",
            protocol: "tcp",
            port: "80",
            sourceIps: ["0.0.0.0/0", "::/0"],
            description: "HTTP (redirect to HTTPS)",
        },
        {
            direction: "in",
            protocol: "tcp",
            port: "443",
            sourceIps: ["0.0.0.0/0", "::/0"],
            description: "HTTPS (Traefik TLS termination)",
        },
        {
            direction: "in",
            protocol: "tcp",
            port: "8000",
            sourceIps: sshAllowedIps,
            description: "Coolify UI (restricted)",
        },
        {
            direction: "in",
            protocol: "icmp",
            sourceIps: ["0.0.0.0/0", "::/0"],
            description: "ICMP (ping)",
        },
    ],
});

const firewallAttachment = new hcloud.FirewallAttachment(
    "mercato-firewall-attachment",
    {
        firewallId: firewall.id.apply((id) => parseInt(id)),
        serverIds: [server.id.apply((id) => parseInt(id))],
    },
);

// ---------------------------------------------------------------------------
// Stack Outputs
// ---------------------------------------------------------------------------
export const serverIpv4 = server.ipv4Address;
export const serverIpv6 = server.ipv6Address;
export const serverStatus = server.status;
export const serverPrivateIp = "10.10.1.10";
export const sshPrivateKey = pulumi.secret(sshKeypair.privateKeyOpenssh);
export const sshCommand = pulumi.interpolate`ssh -i <key-file> root@${server.ipv4Address}`;
export const coolifyUrl = pulumi.interpolate`http://${server.ipv4Address}:8000`;
export const appUrl = pulumi.interpolate`https://${server.ipv4Address}`;
export const networkId = network.id;
