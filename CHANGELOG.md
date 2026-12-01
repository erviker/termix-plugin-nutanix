# Changelog

## 1.0.1

### Security

- Links between Nutanix VMs and Termix hosts are now worked out for each request. Before, the 15 second inventory cache held them, so one user could see the names and ids of another user's Termix hosts, and an import could skip VMs that only another user had linked.
- Prism Central and Prism Element URLs must use `https://`. Plain `http://` is refused, because the plugin sends the Prism login with every request.
- Error replies no longer include the body Prism sent back. It goes to the plugin log instead.
- Import requests take at most 1000 VM ids and a folder name of at most 128 characters, with control characters removed.
- A failed VM power change is now written to the audit log too.

### Added

- `SECURITY.md` with how to report a vulnerability.

## 1.0.0

### Added

- Initial release of the Nutanix plugin for Termix (`nutanix`).
- Prism Central v3 inventory for clusters, AHV hosts, and virtual machines.
- Per-node CPU, RAM, disk usage, and expandable VM overview cards on the Overview tab.
- Per-VM CPU, RAM, vDisk, and storage controller IOPS/bandwidth telemetry in both the VMs view and node VM overviews.
- Optional Prism Element v1/v2 telemetry for per-host CPU/memory/disk usage, VM controller stats fallback, and storage containers.
- Multi-NIC IP and case-insensitive host matching between Nutanix VMs and Termix hosts.
- VM power control (`ON` and `OFF`) with audit logging and Operations Center integration.
- Bulk and per-VM host import into a configurable Termix host folder.
