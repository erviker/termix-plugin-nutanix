# Security policy

## Supported versions

Only the newest release of `termix-plugin-nutanix` gets security fixes. Releases cannot change once published, so a fix always ships as a new version.

## Reporting a vulnerability

Please report security problems privately through GitHub's [private vulnerability reporting](https://github.com/erviker/termix-plugin-nutanix/security/advisories/new). Do not open a public issue.

Include the plugin version, the Termix version, what you did and what happened. You can expect a first answer within seven days.

## Scope

The plugin talks to Nutanix Prism Central and Prism Element with the login an admin enters in the plugin settings, and reads and creates Termix hosts as the signed-in user. Problems in Termix itself go to the [Termix project](https://github.com/Termix-SSH/Termix).
