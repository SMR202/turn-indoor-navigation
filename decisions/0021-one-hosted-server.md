# ADR-0021: One hosted server with passwords, invitations and setup codes

Status: accepted, 2026-12-30. Owner's brief: make TURN ready to launch while the beacons are in transit.

## Context

The API had only a development sign-in without passwords, sessions that never ended, no limits and no way to be deployed. The visitor app found it only on a local network. Entry-marker codes were JSON that a phone's own camera cannot open. Phones could set up beacons for private local venues only.

## Decision

- **One process, one address.** The API serves TURN Studio at `/studio/` and the visitor web app at `/`. SQLite stays: one small machine and one volume carry a pilot, and nothing else has to be run or paid for.
- **Passwords by invitation.** Accounts are made by an owner or TURN staff, who pass on a one-time link. Passwords are stored with scrypt; session, invitation and setup secrets are stored only as hashes. Sessions end after 30 days. TURN sends no email yet.
- **Setup codes for phones.** Studio shows an 8-character code, valid for 15 minutes and for one phone. The phone gets a right to that venue's beacons for 30 days. It is not a Studio session, and Studio can take it away.
- **Printed codes are web links** (`/v/<venue>?anchor=<marker>`). They open the installed app, else the web app. Old JSON markers still work in the app's scanner.
- **Production refuses unsafe settings** rather than ignoring them.
- **A map can only replace venues of its own organisation.** Before, a published map that listed another customer's venue as superseded hid that venue.

## Consequences

- One machine is one point of failure, and a deployment interrupts service for some seconds. Phones keep working on venues they have opened, from their cached copy. Move to a managed database when a second machine is needed.
- Every published venue is public. Venues shown to some people only are not supported yet; maps without permission to publish must stay unpublished.
- Request limits are held in memory and start again with the server.
- Everyone signs in again once after this change.
