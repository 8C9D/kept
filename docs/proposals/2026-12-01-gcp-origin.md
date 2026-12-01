# Moving the API origin to a Google Cloud e2-micro VM — plan, 2026-12-01

**Status, 2026-12-01:** plan only. Nothing exists on Google Cloud, no DNS or Cloudflare setting has changed, no secret has moved, and the Azure VM serves `api.keptapp.net`. The owner triggers the migration. When it runs, the cutover commit carries a `docs/DECISIONS.md` entry, spec §4.2, the Runbook, the root `CLAUDE.md` topology and `README.md` together (§11).

The requirements any host must keep are §1 of `2026-09-03-free-hosting.md`, with one amendment since: exports stream (2026-10-31), so memory is sized at about 1 GB plus swap rather than by the export budget. The previous move, `2026-10-02-azure-students-origin.md`, is the template for this one, and its lessons are carried in Runbook §5.

Anything below marked *(not confirmed)* was not confirmed on a live Google page on 2026-12-01. Prices are Google's USD list prices as fetched that day; an account billed in another currency pays the SKU price in that currency.

---

## 1 · Why Google Cloud e2-micro

The origin needs a host that can serve a public App Store release (the listing became public on 2026-12-01, `docs/DECISIONS.md`) for years, at close to no cost and with no credit that runs out. Of the options researched that day, a Google Cloud `e2-micro` VM is the cheapest that meets every requirement. The VM and its disk are in the Always Free tier, which has no end date. The static external IPv4 address is billed, at about US$3.65 a month.

| Requirement | e2-micro |
|---|---|
| Always on, never scaled to zero | Yes. A standard (not Spot) VM, and the Free Tier covers exactly that: "1 non-preemptible `e2-micro` VM instance per month". |
| CPU after the response (exports, parse sweep) | Yes. It is a VM, with 2 vCPUs at 12.5% each (25% of one core sustained), bursting to 100% for about 30 s at full use. §2. |
| Outbound IPv4 | Yes, with an external IPv4 address (§3.4). `appleid.apple.com`, `github.com` and `ghcr.io` still have no AAAA record (re-checked 2026-12-01). |
| About 1 GB of RAM plus swap | 1 GB. Exports stream: under 450 MiB RSS locally, never measured on a VM or against real R2. The rehearsal measures both (§6 E5). |
| The Node Docker image | Unchanged. `node:24-slim` has an amd64 build; this VM is x86_64, where the Azure one is Arm. |
| Neon (AWS `us-east-2`, Ohio) and R2 stay | Yes. Nothing about either changes. |

**Rejected:**

| Option | Why not |
|---|---|
| The current VM under pay-as-you-go billing | About US$21/month at list for the same VM, 64 GB premium disk and IP. |
| OVHcloud VPS-1 (Canada) | From about US$4.54/month for 4 GB, more than needed and more than this. Currency, commitment and IPv4 terms not checked. |
| Fly.io's free allowance | A US$5/month usage credit. 512 MB fits inside it but needs an export rehearsal at 512 MB; 1 GB is billed in full (about US$6.70). |
| Oracle Always Free | No capacity, ever (2026-09); ruled out. |
| Render, Railway, Northflank free tiers; Koyeb | Sleep when idle, bar production use, or no longer offer a free plan. |
| Cloudflare Containers | About US$12/month. |

## 2 · Is an e2-micro enough

**Memory.** 1 GB, of which the host takes a share before the container starts: Ubuntu, Google's guest agent, `dockerd`, `containerd` and `cloudflared`. The container's `mem_limit` is set from a measurement of that share (§4), not guessed. An export of everything peaks well under the limit if the local numbers hold on the VM, and the rehearsal finds out whether they do.

**CPU.** 25% of a core sustained. Serving requests is light. Three things are not: boot (`tsx` transpiles the source at start), an export (level-1 deflate of every image), and building the image. The first two are measured in the rehearsal. The third is moved off the VM (§4).

**Disk.** A standard persistent disk is the only Free Tier disk, and Google sizes its performance per GiB: 0.75 read IOPS, 1.5 write IOPS and 0.12 MiB/s each, with no baseline listed. At 30 GB that is about 22 read IOPS, 45 write IOPS and 3.6 MiB/s. Two things follow:

- **Swap is a safety net, not working memory.** Writing 1 GiB of swap at 3.6 MiB/s takes nearly five minutes, during which the API answers nothing. So the container's own swap is bounded (§4), and a runaway process gets a quick out-of-memory restart instead of a VM that stalls for minutes.
- **Building the image on the VM is the slowest thing it could do.** `npm ci` writes thousands of small files while the live API competes for the same RAM and disk, which is why §4 builds elsewhere.

Size the disk at the full 30 GB, because its performance grows with its size.

**Predictions, written before anything is measured.** The rehearsal fills in the last column; a gap between the two is recorded, not explained away.

| Quantity | Predicted | Basis | Measured |
|---|---|---|---|
| Host memory in use after bootstrap, `cloudflared` up, no container | 250-350 MiB | Ubuntu 24.04 + guest agent + Docker + `cloudflared` | |
| API container at idle | 200-250 MiB | 202 MiB at start on Azure, 2026-10-02 | |
| Boot to `Kept API listening on port 3000` | 15-45 s | `tsx` at start on a quarter core with a 30 s burst | |
| Full-year export: container peak | 300-450 MiB, no swap-in | 308 MiB for 250 MiB of images locally (spec §4.2) | |
| Full-year export: duration | under 3 min | level-1 deflate; all production images totalled 176 MB on 2026-10-31 | |
| Image build on the VM, cold, API running | 8-20 min, `/health` over 2 s at least once | 40 s on Azure's 2 full vCPUs | |
| Image pull from the registry | 2-5 min | about 600 MB unpacked at about 3.6 MiB/s | |
| TCP connect to Neon from `us-central1` | 12-25 ms | via the Chicago corridor; 61 ms from Azure West US | |
| TCP connect to Neon from `us-east1` | 15-35 ms | §3.3 | |
| Authenticated list, `api-next` (GCP) against `api` (Azure), median | 50-150 ms faster | about 40 ms saved per database round trip, several per request | |

## 3 · Google Cloud: the account and the VM

### 3.1 What the owner sets up

1. **The Google account** that will own the project, with 2-step verification on. Production now depends on it.
2. **A billing account.**
   - **Free Trial eligible** (never a paying Google Cloud, Maps or Firebase customer, and never trialled): the trial gives US$300 for 90 days, which would absorb the IP charge for the first three months. **Upgrade it to a Paid billing account before the cutover.** At 90 days, or once the credit is spent, an un-upgraded trial account is closed and every resource on it is stopped. After a 30-day grace period they are deleted. Upgrading keeps the remaining credit and the Free Tier.
   - **Not eligible:** create a Paid billing account directly.
   - Choose the billing currency at creation. Whether it can be changed later is *(not confirmed)*.
3. **A project** (display name `kept-prod`) linked to that billing account. The generated project ID stays out of this repository.
4. **A budget alert** on the billing account: **US$5 per month**, alerting at 90%, 100% and 200% of actual spend and at 100% of forecast, by email to the billing administrators.
   - Expected spend is US$3.65 (73%). A misconfiguration such as a balanced disk, a non-free region or a second VM pushes the forecast over within days.
   - A budget only alerts; it never stops anything. Google's newer spend-cap budgets explicitly do not pause persistent compute or storage, and a cap that stopped production would be the wrong tool anyway.
5. **Enable the Compute Engine API** on the project. This creates the `default` VPC with four default firewall rules: `default-allow-internal`, and `default-allow-ssh`, `default-allow-rdp` and `default-allow-icmp`, each open to `0.0.0.0/0`.
6. **Decide how SSH works** (§3.5). The recommended path needs the Google Cloud CLI on the Mac, which is an install and so needs the owner's yes. The VM itself can be created from Cloud Shell in the console without it.

**Free Tier facts that constrain everything below** (Google's Free Tier page, last updated 2026-12-01):

- The Free Tier is calculated **per billing account**, not per project.
- The e2-micro allowance is by time: the e2-micro instances on the account together get as many free hours as the month has, in `us-west1`, `us-central1` or `us-east1` only.
- 30 GB-months of **standard** persistent disk.
- 1 GB of egress from North America per month, which Standard Tier networking does not use (§3.4).
- Google may change or remove the limits **with 30 days' notice**.

### 3.2 The VM's settings

| Setting | Value | Why |
|---|---|---|
| Name | `kept-api` | Matches the Runbook's vocabulary. |
| Region / zone | The probe's winner (§3.3), default `us-central1`; any zone in it (if a zone reports no capacity, try another) | The static address is regional, so any zone in the region works. |
| Machine type | `e2-micro` | Free Tier. |
| Provisioning | Standard, not Spot; automatic restart on; on host maintenance, migrate | Always on. *(Live migration for e2 shared-core: not confirmed.)* |
| Image | **Ubuntu 24.04 LTS, x86/64**: family `ubuntu-2404-lts-amd64`, project `ubuntu-os-cloud` | The bootstrap was proven on 24.04, which Google supports until June 2029. **Not** Ubuntu Pro, a premium image billed per hour. Not the Arm image, which e2 cannot run. 26.04 LTS exists and is not needed for this move. |
| Boot disk | **Standard persistent disk (`pd-standard`), 30 GB**, deleted with the instance | The only disk type the Free Tier covers. A balanced disk is $0.000136986/GiB-hour, about US$3.00/month at 30 GB. Choose the type explicitly. |
| Snapshots / backup schedule | None | The VM is stateless: git, the env file and the tunnel token. The env file's copy should live in the owner's password manager. The Free Tier page lists no snapshot allowance. If the console offers a data-protection or snapshot schedule, choose none. |
| Network interface | `default` network, **Standard tier**, external IPv4 = the reserved static address `kept-api-ip`, no IPv6 | §3.4. |
| Firewall | Ingress tcp:22 from `35.235.240.0/20` (IAP's range) to network tag `kept-ssh` only. `default-allow-ssh`, `-rdp` and `-icmp` deleted. No 80/443 | The tunnel is outbound-only, so nothing else needs to reach the VM. |
| Service account | **None** | Google warns the default compute service account may hold the project's Editor role. Nothing on this VM calls a Google API. |
| OS Login | On (`enable-oslogin=TRUE`) | §3.5. |
| Shielded VM | Secure Boot, vTPM, integrity monitoring on | Hardening; nothing on the VM loads unsigned kernel modules. |
| Deletion protection | On | A misclick cannot delete production. |
| Ops Agent / observability add-ons | Not installed | It costs memory on a 1 GB machine. Logs stay where they are today: Docker's json-file log and the request log (Runbook §7). |

The same settings as commands, runnable in Cloud Shell or with a local `gcloud` *(not run; flag spellings from Google's documentation, so check each with `--help` first)*:

```sh
gcloud config set project <project-id>
gcloud services enable compute.googleapis.com

# Firewall: SSH from IAP's range only, nothing else inbound.
gcloud compute firewall-rules delete default-allow-ssh default-allow-rdp default-allow-icmp
gcloud compute firewall-rules create allow-ssh-from-iap --network=default --direction=INGRESS \
  --action=allow --rules=tcp:22 --source-ranges=35.235.240.0/20 --target-tags=kept-ssh

# Standard tier, and the address.
gcloud compute project-info update --default-network-tier=STANDARD
gcloud compute addresses create kept-api-ip --region=<region> --network-tier=STANDARD

# The VM.
gcloud compute instances create kept-api --zone=<zone> --machine-type=e2-micro \
  --network-interface=subnet=default,network-tier=STANDARD,address=kept-api-ip \
  --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
  --boot-disk-type=pd-standard --boot-disk-size=30GB \
  --no-service-account --no-scopes --metadata=enable-oslogin=TRUE \
  --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
  --tags=kept-ssh --deletion-protection
```

### 3.3 Region: `us-central1` or `us-east1`, settled by measurement

The Free Tier offers three regions, and `us-west1` (Oregon) is the wrong side of the country from Neon's Ohio. Google's own Columbus region, `us-east5`, would sit next to Neon but is outside the Free Tier.

Between the remaining two, neither has a published round-trip time to AWS `us-east-2`:

- **Geography** slightly favours `us-east1`: South Carolina is about 850 km from Columbus in a straight line, against about 1,050 km for Iowa.
- **The one published data point** points the other way, though it is weak evidence. GitLab's region-selection test, a k6 load test from AWS against a GitLab service hosted in GCP `us-east1`, measured a 43.8 ms median from `us-east-2` against 23.6 ms from `us-east-1`. That suggests the South Carolina-to-Ohio path is longer than the map. Iowa reaches Ohio along the Chicago corridor.
- **Every database query pays this distance**, several times per request. That makes it the one choice in this plan worth measuring rather than guessing. The previous move measured it after the fact: 61 ms from West US.

**The probe** takes about 30 minutes and costs under US$0.05.

1. Create a throwaway e2-micro in each region: Standard tier, an ephemeral IP, a 10 GB standard disk, no service account, tag `kept-ssh`.
2. Over `gcloud compute ssh --tunnel-through-iap`, take 20 TCP connects to the Neon pooled endpoint's host on port 5432 (python's `socket.create_connection`), and report the median and minimum. The owner supplies that host. It is the host part of `DATABASE_URL` and carries no credential.
3. On the same VMs, take 20 `curl -w '%{time_connect}'` samples against `https://api.keptapp.net/health`. That measures the distance to the Cloudflare edge the tunnel would use.
4. Delete both VMs.

**Rule:** the lower Neon median wins. Within 3 ms, `us-central1` wins. The probes' hours come out of the same Free Tier allowance and cost pennies.

### 3.4 Network: why a static IPv4, and why Standard tier

**An external IPv4 is needed even though the tunnel is outbound-only**, because outbound is the whole point. A Compute Engine VM with no external address has no route to the internet. The API needs one at boot and at every request: Neon, R2, Anthropic, Apple's sign-in keys at `appleid.apple.com`, GitHub for the deploy, the image registry, and Cloudflare's tunnel edge.

There is no cheaper route out:

- **Cloud NAT** bills its own address at the same $0.005/hour, plus its gateway *(gateway price not confirmed)*.
- **IPv6-only** cannot reach Apple's key endpoint or GitHub at all. The Neon endpoint does have an AAAA record.

**Static rather than ephemeral:**

- In use, both cost the same: **$0.005/hour, about US$3.65/month**.
- The static address survives a stop/start or a VM rebuild, so nothing that names it (the fallback SSH alias, any allow-list) breaks.
- The tunnel itself does not care which address it leaves from.
- **Two billing traps:**
  - A static address attached to a **stopped** VM still counts as in use and keeps billing.
  - One left **unattached** bills at $0.01/hour (about US$7.30/month). Release it at teardown.

**Standard tier, not Premium:**

- Google: "Always Free usage limits do not apply to Standard Tier". So choosing Standard gives up the Free Tier's 1 GB of egress.
- In return, Standard Tier has its own allowance: **the first 200 GiB a month free per billing account**, then $0.085/GiB. Premium charges $0.12/GiB to North America after its free 1 GB.
- The tier does not change the price of the address or the VM.
- What Standard gives up is Google's backbone. Traffic leaves Google near the region and crosses ordinary ISP networks. Both of this VM's peers (Cloudflare's edge and AWS Ohio) are near those regions, and the probe measures with the tier production will use.
- The VM's egress is mostly export zips uploaded to R2: a full-year export is about one year's images, around 0.2 GiB today. A few exports in tax season would exceed Premium's 1 GB and never approach Standard's 200 GiB.
- The address and the interface must both be Standard; one interface cannot mix tiers.

**Firewall.** Inbound is SSH from IAP's range and nothing else. Google clamps TCP MSS to the VPC's default 1,460-byte MTU, and `cloudflared`'s QUIC packets fit under it, so no MTU change is proposed. The rehearsal's TLS boot probes, export upload and tunnel would show it if that were wrong.

### 3.5 SSH: IAP and OS Login (recommended), with a no-install fallback

**Recommended: OS Login over IAP TCP forwarding.**

- Port 22 accepts connections only from Google's IAP range, so the VM is not reachable for SSH from the internet at all.
- Each connection is authorised by the owner's Google identity and IAM, and IAP charges nothing for this.
- With OS Login, Google ties the Linux account to that identity and the key to the profile. The instance then ignores keys in metadata, and revoking access is an IAM change. Google recommends it.

**What the owner needs:**

- The Google Cloud CLI on the Mac (an install, so ask first).
- The IAP-secured Tunnel User role, plus OS Admin Login for `sudo`. A project Owner should already hold both; grant `roles/compute.osAdminLogin` explicitly if `sudo` is refused.
- A **fresh keypair**, used for nothing else: `ssh-keygen -t ed25519 -f ~/.ssh/kept_gcp -C kept-gcp`, with a passphrase held in the macOS keychain, and no e-mail address in the comment.
- The key registered to the profile: `gcloud compute os-login ssh-keys add --key-file ~/.ssh/kept_gcp.pub`. The POSIX username comes from `gcloud compute os-login describe-profile`.
- The alias, in `~/.ssh/config` (kept out of the repository, like the username and project ID):

```
Host kept-gcp
  HostName kept-api
  User <os-login-username>
  IdentityFile ~/.ssh/kept_gcp
  IdentitiesOnly yes
  ProxyCommand gcloud compute start-iap-tunnel %h 22 --listen-on-stdin --project=<project-id> --zone=<zone> --verbosity=warning
```

`deploy.sh kept-gcp <commit>` and every Runbook `ssh <ssh-host>` command work through that alias unchanged.

**Fallback, if the CLI is declined:**

- Turn OS Login off, put a metadata SSH key on the instance only, and turn on "Block project-wide SSH keys".
- Open tcp:22 key-only, either from anywhere (today's Azure posture) or from the owner's current address. The second breaks whenever a residential address changes.
- The alias names the static address.

**Not confirmed:**

- That OS Login works on a VM with no service account. If login fails, attach a new service account holding no roles.
- That `usermod` refuses OS Login users, who are not in `/etc/passwd`. §4 uses `gpasswd`, which reads the user through NSS.

## 4 · What changes in the repo

The diffs below are described, not applied. They land in one reviewed commit **before** the rehearsal, because the rehearsal uses them. There is no application code change.

**`server/ops/prod/docker-compose.prod.yml`**

- `mem_limit: 900m` becomes the measured value: MemTotal, minus host memory in use with `cloudflared` up and no container (§6 C5), minus 64 MiB, rounded down to 32 MiB. The prediction is about **640m**.
  - If the formula gives under 576m, trim the host first (for example, Google's VM Manager agent `google-osconfig-agent`, if present and unused) rather than squeeze the API.
  - The reason is not the API's own size. With 900m the container can take RAM from `cloudflared`, `dockerd` and `sshd`, swapping out the process every request passes through.
- `memswap_limit: 2g` becomes `1g`. That bounds the container's swap at about 384 MiB on a disk that writes 3.6 MiB/s (§2). A runaway gets a quick OOM restart rather than minutes of stall; the outbox and the export job's retry absorb the restart.
- The header's memory bullet is rewritten around §2 of this document. The image name stays `kept-api:${KEPT_IMAGE_TAG}`, so Runbook §1 "Change a secret" and §3 rollback keep working as written.

**`server/ops/prod/bootstrap-vm.sh`**

- **Header:** "a 1 GiB VM, Arm or x86_64". The swapfile stays 2 GB. The comment says that on a standard persistent disk it is a safety net against OOM, not working memory.
- **The tunnel hand-step text** becomes: "the token of the tunnel created for THIS host. Never the token another host's connector uses: two connectors on one tunnel are replicas, and Cloudflare splits live traffic between them."
- **The docker group:** `sudo usermod -aG docker "$USER"` becomes `sudo gpasswd -a "$(id -un)" docker`, which works for local and OS Login accounts alike.
- **Ownership:** `chown "$USER":"$USER"` and `install -o "$USER" -g "$USER"` become `"$(id -un)":"$(id -gn)"`, since an OS Login user's group comes from NSS.
- **Ends by printing `free -m` and `swapon --show`**, so the host share that sets `mem_limit` is in the bootstrap's own output.
- **Unchanged:** the Docker and `cloudflared` repositories (already architecture-neutral). Also unchanged: unattended-upgrades and the `cloudflared` drop-in. Google's Ubuntu image enables unattended-upgrades already, and the reconfigure is idempotent.

**`server/ops/prod/deploy.sh`: build in CI, pull on the VM**

- **Default path.** After the checkout (still needed for the compose file and the sha), the VM pulls `ghcr.io/<owner>/kept-api:<sha12>` and re-tags it `kept-api:<sha12>`. The sha is the same 12 characters the script already computes. Then it runs `docker compose up -d --no-build api`.
  - `--migrate` is unchanged and runs `db:migrate` from the pulled image before the swap.
  - If the registry has no image for the commit, the script stops and names the workflow to run.
- **New flag, `--build-on-vm`:** today's path, building on the host. The Azure VM needs it during the keep, because it is Arm and CI builds amd64. It is also the way to deploy if the registry is unavailable.
- **After a successful `up`:** remove `kept-api` images other than the running one and the two newest, so rollback targets remain (Release-Checklist 3.6.3) and the 30 GB disk does not fill.

**`.github/workflows/server-image.yml` (new)**

- **Triggers:** push to `main` touching `server/**`, plus `workflow_dispatch` with a `ref` input, for building any earlier commit (a rollback target, say).
- **The job:**
  - Runs on `ubuntu-24.04`, pinned like `server.yml`, with `packages: write`.
  - Builds `server/` natively for amd64.
  - Pushes `:<sha12>`, with the `org.opencontainers.image.source` label pointing at this repository.
- **The package should be public.** The image is this public repository's code plus its dependencies, and secrets reach the container only from `/etc/kept/kept.env` at run time. A private package would need a registry token on the VM, a new secret, and that is rejected.
  - Whether the first push creates the package private is *(not confirmed)*. Making it public is one setting, and it is the owner's call because it publishes something.
- **Why build elsewhere:**
  - The deploy already depends on GitHub, through `git fetch`.
  - The VM then never runs `npm` while serving.
  - "Ship the commit that is on `main`" still holds: CI builds the pushed commit, never a laptop's working tree.
  - **Rejected: building on the Mac.** It has no container runtime, so this would mean another install, plus emulated amd64 builds.
  - **Rejected: Cloud Build with Artifact Registry.** More Google configuration for the same result.
- The rehearsal still measures an on-VM build (§6 E6), so the fallback's cost is known.

## 5 · Secrets

**No value changes.** `/etc/kept/kept.env` moves byte for byte:

- `DATABASE_URL` and the `STORAGE_*` values: same Neon endpoint, same bucket.
- `SESSION_JWT_SECRET`: a new one would sign everyone out.
- `EDGE_SHARED_SECRET`: the Transform Rule adds one value for every hostname.
- `ANTHROPIC_API_KEY`, `APPLE_CLIENT_ID`, `APPLE_WEB_CLIENT_ID` and `WEB_ORIGIN`.
- The three Apple revocation variables stay unset, as they are today.

**How it gets there, without a value passing through a session.** The owner runs, in his own terminal:

```sh
ssh <azure-host> 'cat /etc/kept/kept.env' \
  | ssh kept-gcp 'umask 077 && cat > /etc/kept/kept.env.new && mv /etc/kept/kept.env.new /etc/kept/kept.env'
```

The file streams from VM to VM through a pipe on the Mac. It is never displayed, never written to the Mac's disk, and copies exactly what production runs, not a remembered version. The password manager copy is the fallback source.

A session may then verify with commands whose output carries no value:

- the two files' `sha256sum` match;
- `stat` shows `/etc/kept` 700 and the file 600, owned by the login user;
- `grep -o '^[A-Z_]*=' /etc/kept/kept.env` lists the names, which must match `kept.env.example` (Release-Checklist 3.2.1).

**What must not be duplicated in a confusing way:**

- **The tunnel token.** It is not in `kept.env`. `cloudflared service install` writes it into the systemd unit. **Never** copy `/etc/systemd/system/cloudflared.service` or `/etc/cloudflared` from Azure, and never install `kept-api`'s token on the new VM. A second connector on the same tunnel is a replica, and Cloudflare splits live traffic between the two hosts. The new VM gets the token of a new tunnel (§6 D2).
  - The check after installing: `kept-api` still lists exactly one connector (Azure), and the new tunnel lists one (GCP).
- **No rotation during the move.** For 30 days two hosts hold the same production secrets on purpose, so either can serve. A rotation in that window would have to land on both, or rollback would bring back a stale secret. Rotations (Release-Checklist 3.2.4) wait until the Azure disk is deleted.
- After teardown the secrets live in exactly two places, both the owner's: the GCP VM and the password manager.

## 6 · Steps

Steps marked **(owner)** are the owner's own. Steps marked **(owner asks)** touch production and run only when the owner asks in that session. Everything else can run in a session once the owner has asked for the migration.

**Schedule:** finish the move before the build goes to App Review, not during it. A reviewer hitting the API mid-cutover is avoidable. Release-Checklist Phase 3 then checks the host the app will actually ship against.

**One change at a time.** The new VM runs exactly the server code the Azure VM runs. The check: `git diff --stat <Azure's sha>..<commit> -- server/src server/drizzle server/package.json server/package-lock.json server/Dockerfile` is empty. §4's commit sits on top of that code.

- Undeployed server work never rides along with the move. On 2026-12-01 there is some: the privacy-choices build, with migration `0010`.
- Ship that work first, as its own Runbook §1 deploy to Azure with `--migrate` (Release-Checklist 3.1.2). Then move the host on top of it.
- `deploy.sh` checks out commits from `origin`, and a `workflow_dispatch` workflow must be on the default branch. So §4's commit has to be on `main` and pushed before the rehearsal, and pushing is the owner's call.

### A · Account and project

1. **(owner)** §3.1 steps 1-5: account, billing (trial upgraded to Paid before cutover), project, budget, Compute Engine API.
2. **(owner)** Decide SSH (§3.5) and the CI image path (§4). Install the Google Cloud CLI if IAP is chosen.
3. Create the keypair and register the key (§3.5).

### B · Region probe

4. Apply the firewall rules from §3.2.
5. Run the probe in both regions (§3.3), record both medians against the predictions, delete both probe VMs, and pick the region.

### C · The VM

6. Reserve `kept-api-ip` in the chosen region and create `kept-api` (§3.2).
7. Write the alias and run `ssh kept-gcp true`.
   - **Check:** from the Mac, a direct TCP connect to the static address on port 22 times out. SSH works only through IAP.
8. Run `ssh kept-gcp bash -s < server/ops/prod/bootstrap-vm.sh` (the current script plus §4's fixes).
   - **Check:** swap active; Docker, compose and `cloudflared` versions printed; `/etc/kept/kept.env` is the unfilled template; the `free -m` figure is recorded. That figure is the host share behind `mem_limit`.
9. Land §4's commit on `main` (compose `mem_limit` from step 8, bootstrap, `deploy.sh`, the workflow), reviewed. **(owner)** Push it, and make the package public after the first workflow run.
   - Its server code must equal Azure's (`git -C /opt/kept rev-parse HEAD` on the Azure VM, Release-Checklist 3.1.1; see "One change at a time").
   - Its push builds the image.

### D · Secrets and the second tunnel

10. **(owner)** Copy the env file (§5). The session verifies hashes, modes and names.
11. **(owner)** Create the tunnel and install its connector.
    - In Cloudflare: Networking → Tunnels → Create tunnel (`cloudflared`), named **`kept-api-gcp`**. The name says where its connector runs, and every host move needs a new tunnel anyway.
    - Install its connector from the clipboard, never printed: `pbpaste | ssh kept-gcp 'read -r T && sudo cloudflared service install "$T"'`.
    - **Check:** `systemctl is-active cloudflared` on the VM; `kept-api-gcp` shows one healthy connector; **`kept-api` still shows exactly one, Azure's.**
12. **(owner)** On `kept-api-gcp` → Routes, add the published application route `api-next.keptapp.net` → `http://localhost:3000`. No record of that name exists (removed 2026-11-21), so the route's save creates the proxied CNAME.
    - **Check:** the DNS page shows `api-next` proxied, pointing at the new tunnel.
13. **(owner)** Widen the `edge-secret` Transform Rule's expression to `http.host in {"api.keptapp.net" "api-next.keptapp.net"}`. Touch the expression field only: the rules pages print the header's value (Runbook §5).

### E · Rehearsal on `api-next.keptapp.net`

14. **E1:** run `server/ops/prod/deploy.sh kept-gcp <§4's commit>`, without `--migrate`. Azure already runs this server code, so the schema is current.
15. **E2, Runbook §1 against `api-next`:**
    - `docker compose ps` shows `healthy`.
    - The log shows the storage probe, the parse model, `Sign in with Apple token revocation is DISABLED` (as on Azure) and `Kept API listening on port 3000`. Record the boot time.
    - `curl -i https://api-next.keptapp.net/health` answers 200.
    - `curl -i https://api-next.keptapp.net/api/me` answers **401** with `{"error":{"code":"unauthorized",...}}` and `Cache-Control: no-store`. A 403 means the Transform Rule does not cover `api-next`; a 530, no connector; a 404 without a body, no route.
16. **E3:** one authenticated request with a session token the owner supplies.
    - `GET /api/me` answers 200.
    - The first page of `GET /api/receipts` returns the same ids through `api-next` as through `api`. Compare a hash of the sorted ids, not the content.
    - The VM's request log shows `authenticated: true`.
17. **E4, reboot test** (Release-Checklist 3.6.2): `sudo reboot`. The container and `cloudflared` return by themselves, and step 15's checks pass again.
18. **E5, full-year export (owner asks).** It writes an `export_jobs` row and a zip under `exports/`, both on the owner's own account.
    - `POST https://api-next.keptapp.net/api/export` with the owner's largest fiscal year, for example `{"fiscalYearEndingIn": 2026}`, then poll `GET /api/export/:id`.
    - Meanwhile on the VM, sample `docker stats --no-stream` and `free -m` every second and keep `vmstat 1` running for swap-in and swap-out.
    - **Pass:**
      - the job completes;
      - the container peak stays under `mem_limit`, with no OOM line in `journalctl -k`;
      - the zip is over 8 MiB, so R2 multipart ran (Release-Checklist 3.7.2), and it downloads, passes `unzip -t`, and its workbook opens.
    - This closes Release-Checklist 3.7.1, which asks for exactly this on the VM.
19. **E6, the fallback's cost.** With the API up, run `docker compose build --no-cache api` under a throwaway tag while polling `https://api-next.keptapp.net/health` once a second.
    - Record the build time, the worst health latency and any OOM. Then delete the test image.
    - This measures `--build-on-vm`; it does not gate the cutover.
20. **E7, latency.** From the Mac, take 30 requests per hostname against `/health`, and against one authenticated route (`GET /api/me`), using the owner's session.
    - Report the median and p90 for `api` (Azure) and `api-next` (GCP), and discard the first request (a Neon wake).
    - Record the GCP VM's TCP connect time to Neon next to Azure's 61 ms.
21. **E8, backups untouched.** Before and after, `npm run db:backup-status` on the Mac is green.
    - The nightly job reads Neon's direct endpoint and R2 through wrangler. Nothing in it touches either VM, and `kept-backup-watch` watches the bucket, not the origin.
22. **E9, exit:** every check above passes and the predictions table is filled in. Otherwise stop. Azure is still serving and nothing needs undoing.
    - **The second parse sweep is safe.** While the rehearsal runs, the GCP container's sweep runs against production beside Azure's. Its write re-checks `WHERE llm_suggestions IS NULL`, so exactly one writer lands (`server/src/parse/llmParseSweep.ts`). The worst case is one duplicated Anthropic call per unparsed receipt. That is safe by design, not observed, so keep the rehearsal-to-cutover gap short.

### F · Cutover (owner asks)

23. **Before:**
    - a `db:backup` run green within 24 hours, or run one; its restore-compare counts are the baseline;
    - both VMs healthy on the same server code;
    - Azure's image tag recorded, for rollback;
    - a quiet hour;
    - the new tunnel's route form open in a second tab with the hostname typed, so the gap in step 24 is seconds.
24. **(owner)** On the old tunnel `kept-api` → Routes, **delete the `api.keptapp.net` route**. On 2026-11-21, deleting a route took its CNAME with it.
    - **Check:** the DNS page has **no** `api` record. Delete it by hand if it is still there.
    - Requests to `api.keptapp.net` fail from this moment.
25. **(owner)** On `kept-api-gcp` → Routes, **add `api.keptapp.net` → `http://localhost:3000`**. This is Runbook §5's order: delete the record, then add the route.
    - **Check:** the DNS page shows `api` as a proxied CNAME to the new tunnel. `dig +short api.keptapp.net` returns Cloudflare addresses.
26. **Checks:**
    - `curl -i https://api.keptapp.net/health` answers 200.
    - `/api/me` answers **401** with the JSON body and `no-store`. A 401 rather than 403 also proves the Transform Rule still adds the header for `api`.
    - One authenticated request with the owner's session answers 200.
    - The GCP request log carries all three; the Azure log stops receiving anything but its own `/health`.
27. **Watch** the GCP log until phone or web traffic arrives (`sessionPresented: true`).
    - Wait until the Azure log has been quiet for **30 minutes**. That covers an export started just before the flip, since its running clock is 30 minutes.
28. **Stop the old API without removing anything.** Run `docker compose -f /opt/kept/server/ops/prod/docker-compose.prod.yml stop api` on Azure, so only one sweep runs. Leave the VM, its image, its env file and its `cloudflared` running; the old tunnel now has no routes. `restart: unless-stopped` keeps the container stopped across reboots.
29. **Remove the rehearsal hostname in the same session.** It points at the same VM as `api`, and the rate limiter covers only `api`.
    - Delete `api-next.keptapp.net` from `kept-api-gcp`, which takes its CNAME with it.
    - Return the Transform Rule expression to `http.host eq "api.keptapp.net"`, editing the expression only.
    - **Check:** `api` `/api/me` still answers 401, not 403; `api-next` no longer answers.
30. Commit the cutover docs (§11).
31. **Next morning:** the nightly backup is green and its counts equal the baseline.

### G · The 30-day keep, then the Azure teardown

32. **For 30 days:**
    - Azure keeps running with the container stopped and the connector up. Rollback is §7.
    - Prefer no server deploy in this window. If one is needed, deploy the same commit to Azure with `--build-on-vm` and stop its container again, so rollback does not bring back older code.
    - Watch the first Google invoice: the IP should be the only charge, with the VM and disk shown as Free Tier savings.
    - The owner checks that the Azure credit lasts through the window.
33. **(owner asks), no earlier than cutover + 30 days:**
    - On Azure, `sudo cloudflared service uninstall` and remove `/etc/kept/kept.env`.
    - In Cloudflare, delete the tunnel `kept-api`. It has had no routes since step 24. Then confirm no DNS record points at it.
34. **(owner)** In Azure, delete the resource group `kept-prod`. It holds the VM, its OS disk, NIC, public IP, network security group and virtual network.
    - **Check:** the resource list is empty and the group is gone.
    - Delete `NetworkWatcherRG` if Azure created it and it holds nothing else.
    - Delete the subscription's budget alert.
    - Then cancel the Azure for Students subscription, or let it lapse at its renewal date, once the owner has confirmed nothing else uses it.
35. **(owner)** Remove the Azure SSH alias, its key and its `known_hosts` entry from the Mac.
36. Commit the teardown docs, the way 2026-11-21 recorded Fly's (§11).

## 7 · Rollback

It is available at any point before step 34, and is the cutover reversed.

1. On Azure, bring the API back on its recorded image: `KEPT_IMAGE_TAG=<recorded sha> docker compose -f /opt/kept/server/ops/prod/docker-compose.prod.yml up -d --no-build api`. Wait for `healthy`.
2. **(owner)** On `kept-api-gcp` → Routes, delete `api.keptapp.net`, and confirm the record is gone. On `kept-api` → Routes, add `api.keptapp.net` → `http://localhost:3000`, and confirm it is proxied.
3. Run step 26's checks against Azure's log, then stop the GCP container.

Neon and R2 are shared by both hosts, so no data moves either way. Rolling back across a migration shipped after the cutover is Runbook §3's caveat.

## 8 · What the clients see

Nothing, apart from the cutover gap. `https://api.keptapp.net` is compiled into the iOS build and the web client and does not change. The TLS certificate is Cloudflare's edge certificate, and the Transform Rule and rate limiter are the same. `SESSION_JWT_SECRET` is the same, so nobody signs in again, and no app update or Pages deploy is involved.

**During the gap** between steps 24 and 25, the hostname does not resolve:

- On iOS, pull-to-refresh fails within 10 seconds with a stated reason, and captures wait in the outbox, then drain.
- The web client shows its request error.
- An image upload already holding a presigned URL goes straight to R2 and is unaffected.
- A resolver that asked during the gap may cache the negative answer for the zone's negative-caching TTL. How long Cloudflare's default is *(not confirmed)*. The outbox carries that too.

## 9 · Costs

| Item | Monthly | Source |
|---|---|---|
| `e2-micro`, one, `us-central1` or `us-east1` | $0, Free Tier (all e2-micros on the billing account share the month's hours) | Free Tier page |
| 30 GB standard persistent disk | $0, Free Tier (30 GB-months); above that, $0.000054795/GiB-hour, about $0.04/GiB-month | Free Tier page; disk pricing |
| Static external IPv4, in use | **$3.65** ($0.005/hour × 730) | VPC pricing |
| Internet egress, Standard tier | $0 up to 200 GiB per billing account; then $0.085/GiB | Network pricing |
| Ingress | $0 | Network pricing |
| IAP TCP forwarding | $0 ("at no charge") | IAP pricing |
| Snapshots | None planned | No Free Tier allowance listed; snapshot price *(not confirmed)* |
| **Total** | **about US$3.65/month**, about US$44/year, plus any sales tax on a Canadian billing address *(not confirmed)* | |

A Free Trial account pays that out of its US$300 credit for the first 90 days.

**What would push it over:**

- **Console defaults left in place:** a balanced disk (about US$3.00 for 30 GB), Premium tier (free egress drops to 1 GB, then $0.12/GiB), or a larger machine type.
- **A non-free region.** Google's Columbus (`us-east5`) and Toronto regions are outside the Free Tier, and an e2-micro there is billed at list, roughly US$6-7/month *(not confirmed)*.
- **A second e2-micro, or more than 30 GB of standard disk, anywhere on the same billing account.** The allowances are per account, so another project's VM counts.
- **A static address held after its VM is deleted** ($0.01/hour, about US$7.30/month). The address also keeps billing while the VM is stopped.
- **A snapshot schedule, an Ubuntu Pro image, or the Ops Agent's logs** beyond Cloud Logging's free allotment *(not confirmed)*.
- **Google withdrawing the Free Tier** on 30 days' notice. The VM and disk at list plus the address come to about US$11/month *(not confirmed)*.
- **The IPv4 price.** Google raised it once, on 2024-02-01, and could again.

## 10 · Risks, open questions, and what is not verified

- **The Free Tier can change on 30 days' notice.** That is enough to move again, and this document is the procedure. The cost if it happens is in §9.
- **e2-micro CPU.** A quarter of a core is fine for two people. Under a public listing, a burst of strangers is the open question: the export and boot measurements cover the heavy paths, and Release-Checklist 3.7.3 covers the burst. The step up is an `e2-small`, which is billed (price *not confirmed*).
- **Disk throughput** is about 3.6 MiB/s at 30 GB, computed from Google's per-GiB figures. That is why swap is bounded and images are built in CI. A rebuild or a large `apt` upgrade will be slow.
- **One VM in one zone**, as today. A zonal outage takes the API down, and the outbox holds captures meanwhile.
- **Open questions for the owner:**
  - Does he already have a Google Cloud account or billing account?
  - Has he used the Free Trial?
  - Does anything else on that billing account already use the e2-micro or disk allowance?
  - Which billing currency?
- **Not confirmed:**
  - live migration for e2 shared-core VMs;
  - OS Login with no service account;
  - `usermod` against OS Login users;
  - the registry package's default visibility;
  - Cloudflare's negative-caching TTL;
  - whether the billing currency can be changed;
  - the `gcloud` flag spellings in §3.2.
- **Unmeasured until the rehearsal:**
  - the region RTTs;
  - the host's memory share;
  - export memory and multipart on real R2;
  - boot time;
  - request latency against Azure.

## 11 · Docs to amend

**At the cutover, in one commit**, worded for a public repository:

- The reason for the move is stated as "a host whose terms and billing suit a public App Store release", in those words.
- No personal identifiers, account, subscription or project IDs, usernames or IP addresses appear.

What the commit changes:

- **`docs/DECISIONS.md`:** a new entry, filed by date under the ordering rule, dated the day the owner triggers the cutover. That is the decision being recorded, as 2026-11-21 dated Fly's destruction by its execution. The entry covers:
  - what was decided (an e2-micro with a Standard-tier static IPv4, a second tunnel, images built in CI), with the alternatives in §1;
  - what ran, with the artifact each step was checked against;
  - the measured numbers against §2's predictions;
  - the 30-day keep.
- **`docs/Kept-Build-Spec.md`:**
  - §4.2's deployment row: the host becomes "a Google Cloud Compute Engine `e2-micro` VM", with the date and the reason above.
  - §4.2's streaming paragraph: "The numbers are not from the VM, and multipart has not yet run against real R2" is replaced with the rehearsal's measurements.
  - §4.4 lists the new workflow.
  - An update-log entry.
- **`docs/Runbook.md`:**
  - the opening "shape of the thing" (Azure becomes Google Cloud);
  - §0's "The origin itself" and "DNS, proxy, rate limiter, tunnel" rows (the host, the tunnel `kept-api-gcp`, SSH through IAP only, with the Azure dates as history);
  - §1 deploy (the CI-built image, `--build-on-vm`, and the ssh alias through IAP);
  - §3 rollback (images are pulled, so "already on the VM" still holds);
  - §5's DNS and tunnel bullets (the new tunnel; `api-next` added and removed; the cutover order seen again; deleting a route takes its CNAME) and the origin-lock note;
  - §7's tunnel name.
- **`CLAUDE.md`, "Production topology":** the host sentence and the tunnel name, with an Azure history line in the style of the Fly one.
- **`README.md`:** currently host-neutral ("one small VM behind a Cloudflare Tunnel"). Re-read it at execution; no change is expected.
- **Also:**
  - `docs/Release-Checklist.md`: 3.5.4 and 3.5.5 (the tunnel name), 3.6.4 ("network security group" becomes the VPC firewall with the IAP range only), 3.10.2 ("subscription lapse" becomes a billing-account or Free Tier change), and 3.10.3 and 3.10.4 (the Google budget, and the card on the billing account);
  - the comments in `server/ops/prod/` if §4's commit left any stale;
  - this document's status line.

**At the teardown**, in a second commit: a `docs/DECISIONS.md` entry and spec update-log line, and the Azure history in the Runbook and `CLAUDE.md`, as 2026-11-21 did for Fly.

## Sources

All fetched 2026-12-01:

- Free Tier and Free Trial: <https://docs.cloud.google.com/free/docs/free-cloud-features> (page last updated 2026-12-01).
- External IP pricing: <https://cloud.google.com/vpc/pricing>.
- Internet data transfer, Premium and Standard: <https://cloud.google.com/vpc/network-pricing>, <https://cloud.google.com/network-tiers/pricing>.
- Tiers: <https://docs.cloud.google.com/network-tiers/docs/overview>.
- Disk pricing: <https://cloud.google.com/compute/disks-image-pricing>.
- Disk performance: <https://docs.cloud.google.com/compute/docs/disks/performance>.
- E2 shared-core: <https://docs.cloud.google.com/compute/docs/general-purpose-machines>.
- Ubuntu image families: <https://docs.cloud.google.com/compute/docs/images/os-details>.
- IAP TCP forwarding: <https://docs.cloud.google.com/iap/docs/using-tcp-forwarding>.
- IAP pricing: <https://cloud.google.com/iap/pricing>.
- OS Login: <https://docs.cloud.google.com/compute/docs/oslogin>.
- Default firewall rules: <https://docs.cloud.google.com/vpc/docs/firewalls>.
- Default service account: <https://docs.cloud.google.com/compute/docs/access/service-accounts>.
- Budgets: <https://docs.cloud.google.com/billing/docs/how-to/budgets>.
- Spend caps: <https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps>.
- MTU: <https://docs.cloud.google.com/vpc/docs/mtu>.
- GitLab's region test: <https://handbook.gitlab.com/handbook/engineering/architecture/design-documents/cells/decisions/019_aws_primary_region_selection_for_cells/>.
