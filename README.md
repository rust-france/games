# Rust-France Docker

**Rust Dedicated Server for Pterodactyl** · Linux amd64 · SteamCMD · Stable Oxide

Rust can print `Server startup complete` even when your plugins are missing. Rust-France checks the game update, verifies the Oxide installation and confirms that Oxide actually loads. Open the startup report in Pterodactyl to see which step took the most time, whether a retry worked and which plugin may need attention.

> **[1.0.3](https://github.com/rust-france/games/releases/tag/1.0.3)** · A timeout during an Oxide download no longer locks you out of the next start. After up to two SteamCMD attempts or three Oxide attempts, check **Next step** in the console. If it says **No file renaming needed**, use **Stop → Offline → Start** in Pterodactyl. [See the recovery checks](#when-preparation-stops).

## Use the image in Pterodactyl

Start with an isolated copy of an existing installation. Stop Rust cleanly, back up the persistent volume and record your previous image. Enter this reference in **Docker Image**.

```text
ghcr.io/rust-france/games:rust
```

The [GHCR package](https://github.com/rust-france/games/pkgs/container/games) provides the rolling `:rust` tag and numbered releases. Use `ghcr.io/rust-france/games:1.0.3` to stay on this version.

Keep your compatible **Startup** command, server identity, port allocations and world settings. Switching images does not initiate a wipe. SteamCMD and Oxide can change installed files, so switching back to a previous image will not restore those files.

<details>
<summary>Check your server configuration</summary>

| Setting | Requirement |
| --- | --- |
| Persistent volume | SteamCMD and Rust already installed in `/home/container`, writable by the non-root container user |
| Steam | App `258550`, public branch, `AUTO_UPDATE` empty or `1` |
| Framework | Set `FRAMEWORK=oxide` for stable Oxide. Carbon and staging builds are unsupported. |
| Startup | A compatible `RustDedicated` command with an explicit server identity and assigned ports. Custom shell scripts are unsupported. |
| World | A procedural map with a size and seed, or an HTTPS custom map URL without size or seed |
| Console | WebRCON enabled, a container-local IPv4 address and a password supplied through the panel’s `RCON_PASS` variable |

Test plugins with native dependencies separately. The runtime excludes npm and libxml2.

</details>

## What happens at startup

| Step | What the image checks |
| --- | --- |
| **1. Update Rust** | Runs SteamCMD with `validate` from the first attempt and checks the current Steam log, manifest and binaries. A recoverable error such as `0x486`, a failed connection or a confirmed timeout allows one retry. The console summarizes the retry without replaying raw Steam output. |
| **2. Install Oxide** | Verifies the official Linux archive, extracts it separately, checks compatibility with Rust and verifies the installed files. Transient failures allow up to three attempts in total. If verification fails, the game stays stopped. |
| **3. Confirm Oxide is running** | Looks for the Oxide core, C# extension and expected Rust extension version during this launch. Uses WebRCON if the console evidence is inconclusive. |
| **4. Check plugins** | Reports compiler errors and compares observed plugin loads with the `.cs` files directly under `oxide/plugins/`. A mismatch alone does not trigger a restart. A server with no plugins can start normally. |

Rust manages world generation and saves. A map that takes more than five minutes to load can finish normally. Update checks run only at startup.

<details>
<summary>How archive verification and recovery work</summary>

The image checks the origin, size and GitHub-published SHA-256 digest of the [latest stable Oxide.Rust release](https://github.com/OxideMod/Oxide.Rust/releases/latest). It rejects downgrades and changed archives under a previously recorded version. Before installing, it checks archive paths and contents and compares the module identifiers of the seven DLLs that Oxide patches.

`Done updating uMod!` confirms the on-disk checks. Runtime confirmation follows once Rust launches.

If Rust reports an unmodded startup and two WebRCON checks agree that Oxide is absent, the image requests a clean stop. After confirming shutdown and checking the world and save, it can reinstall Oxide from the verified archive and start Rust **once more**. A lost connection alone cannot trigger this repair. Custom map URLs and ambiguous saves rule it out. The image does not block player connections during these checks.

</details>

## Read the startup report

In Pterodactyl, open **Files → logs → startup**. The report paths stay the same across upgrades. The first line identifies the file format for compatibility with earlier readers. Read the **Image** line for the release number.

| File | When to open it |
| --- | --- |
| `dernier-demarrage.txt` | Check the latest startup, installed versions and plugin counts. |
| `dernier-incident.txt` | Investigate the most recent incident. Compare UTC timestamps because it can predate the latest successful startup. |
| `history/<startup-id>/rapport.txt` | Review one startup, including the current one. Every restart gets its own directory, even without a wipe. |
| `history/<startup-id>/diagnostic.json` | Inspect structured events for troubleshooting. The text report is easier to read. |

At startup, the image rotates its history to keep up to **30 days** within a **50 MiB** budget. Older records can expire sooner if space runs low.

### Diagnosing an Oxide download

The last failed request appears near the top of the report, even after a successful retry. The UTC timeline shows the release API call, the ZIP request and each redirect followed. Each line identifies the attempt, destination host, elapsed time and HTTP status when available.

For example, the following sequence shows that the API worked and the timeout happened on the redirected download.

```text
Oxide 1/3  |  release API  |  api.github.com  |  HTTP 200  |  0.310 s
Oxide 1/3  |  ZIP request  |  github.com  |  HTTP 302  |  redirect received  |  0.220 s
Oxide 1/3  |  ZIP redirect 1  |  release-assets.githubusercontent.com  |  timeout after DNS (TCP or TLS)  |  curl 28  |  8.002 s
```

A timeout only identifies the last observed connection milestone. Some versions of curl do not report the TCP connection time if TLS never completes. The report groups those cases as `TCP or TLS`. Check the firewall logs at the same UTC time to investigate the cause. The stage stays unknown when curl provides insufficient timing data. HTTP 200 alone does not confirm a complete or valid archive. Signed links, IP addresses, headers and raw curl output are excluded from these events.

### Startup progress and timing

- The console shows the image version at startup and the elapsed time every 15 seconds while SteamCMD runs. The timer resets for a retry. The Steam total includes both attempts.
- The report separates preparation from Rust startup. Steam and Oxide are included in preparation. The total appears once startup is confirmed. These timings exclude the initial Docker image pull.
- When the first compilation error identifies a recognized source file, the report names it. Open `oxide/logs/` for the full compiler message.

### When preparation stops

Look for **Next step** in the console or at the top of `logs/startup/dernier-demarrage.txt`.

- **No file renaming needed** — Click **Stop**, wait for **Offline**, fix the reported issue if needed, then click **Start**. No SSH access is required. Each start runs a full Steam validation and fresh Oxide checks. A failed download can be retried this way even if the previous start also failed.
- **Keep .rust-france/ intact** — Stop and review the report before retrying. An interrupted installation, an uncertain shutdown or a changed recovery record may require investigation. Never delete or rename state files to force a start.
- **Volume busy** — Check for another instance using the same volume. Do not start a second copy.

Each start allows **up to two SteamCMD attempts and three Oxide attempts**, including the initial attempts. Oxide waits 15 seconds between retries. The console identifies the host and network stage when available. A full disk, access denial or an unsafe archive can stop preparation immediately. The image waits for Stop after a failure. It never schedules a restart or starts the game to bypass a failed check.

A valid 1.0.2 recovery record from an Oxide network failure remains usable after a permissions refresh. It still requires the same world, server settings and private marker. If the console shows `previous-attempt-pending-…`, check the suffix in the report. For example, `save-changed` or `map-changed` means the file no longer matches. The image never restores, wipes or edits the world to make it match.

### If the report shows a warning

Run `oxide.version` and `oxide.plugins` separately in the console after startup. Check essential plugin behavior in game, even if the counts match. The image does not update plugins or repair the compiler automatically.

If startup is blocked, record the last step, error code and versions. Keep `.rust-france/` intact for recovery and avoid repeated forced stops. Keep raw logs, passwords and tokens out of public issues.

<details>
<summary>What the plugin counts mean in practice</summary>

| Test scenario | Observed loads / source files | Result |
| --- | --- | --- |
| Online update | **2/2** | SteamCMD recovered from `0x486` on its second attempt. Rust launched once. WebRCON confirmed both plugins. |
| Offline with a cached compiler | **2/2** | The download failed, but the cached compiler started. WebRCON confirmed both plugins. |
| Simulated compiler failure | **0/2** | Oxide loaded. The report flagged a compiler problem. |
| No plugins installed | **0/0** | Normal startup. |

These examples come from isolated tests. The online update moved Rust from build `27466794` to `27502668` and Oxide from `2.0.8115` to `2.0.8159`.

</details>

## Building and licensing

[Build and test locally](BUILD.md) · [Debian source archive](https://github.com/rust-france/games/releases/tag/1.0.0) · [Third-party notices](THIRD_PARTY.md)

The image uses the [ParkerVCP / Pelican Eggs Rust environment](https://github.com/pelican-eggs/yolks/tree/10efc5dc634041daae3665f5f51b312bf0d2fd0c/games/rust) and its console wrapper. Rust-France’s original contributions are available under the [MIT License](LICENSE.md). Third-party components retain their own licenses. Versions 1.0.0 through 1.0.3 use the same parent image and Debian package versions.
