## Context

`Router.getRealm()` creates and initializes a realm for any valid name it has not seen. The gates call it on login (WAMP `HELLO`/authenticate, MQTT `CONNECT`, hyper `LOGIN`). On a masterfree cluster, entry nodes hold the client realms and KV nodes hold one admin surface per realm, both created by the first login.

## Goals / Non-Goals

**Goals:**
- A cluster config can name its application realms, and its entry and KV nodes refuse every other realm.
- A refused login gets a protocol-level answer on every gate.

**Non-Goals:**
- Realm configuration for the basic single-process routers (`bin/basic.ts`, `singledb`, `OneDbRouter`).
- Adding or removing realms at run time; a node reads the list at startup.
- Restricting sync and storage nodes, which clients never log into.

## Decisions

- **Required list (user decision, 2026-12-06).** A cluster must name its realms: `realms` missing, empty or invalid stops a sync or KV node at startup, before it opens a port. Storage nodes do not read it. An optional list would leave typo realms possible on any cluster that forgot it.
- **Entries get the list from sync (user decision, 2026-12-06).** Entry nodes have no config file, only env vars, and should stay that way. Sync nodes already send every entry `INIT_ENTRY_ACCEPTED` on each connect, so that message carries the list (`realms`). An entry starts serving only `sys` (its client ports open after the init quorum anyway), and then serves the union of the latest list from each sync node. A realm added to the config is served once one sync node with the new config reconnects; a realm removed is no longer opened once every sync node dropped it, while a realm already open stays served. Differing lists mean sync nodes run different configs, so the entry logs them. The union rather than the intersection lets a rolling config change add a realm without waiting for every sync node.
- **Mechanism on `Router`, configured only by masterfree.** `setAllowedRealms(names: string[] | undefined)` is a plain setter on the base class, so entry (plain `Router`) and KV (`KvNodeRouter`) need no subclass hook. A realm that already exists is always served: realms initialized directly (the entry's `sys` realm via `initRealm`) are not affected by the list.
- **`sys` always allowed.** Node starters add `INTRA_REALM_NAME` to the list; listing `sys` in the config is rejected, since it is not an application realm.
- **Validation at load.** `Config.getRealms()` rejects a missing or empty list, a non-array, a name failing the realm-name rule (`[a-z0-9_]+`), `sys`, and duplicates, so a broken list stops the node at startup instead of refusing every client.
- **Refusal codes.** WAMP has `wamp.error.no_such_realm` in the spec for exactly this; hyper reuses the same string as its error code. MQTT 3.1.1 has no realm concept (the realm rides in the user name as `user@realm`); return code 5 (not authorized) is the closest fit and is what auth failures already use.
- **One refusal path per gate.** Each gate catches any `getRealm()` failure, so an invalid realm name, which today leaves the client hanging, is refused the same way.

## Risks / Trade-offs

- **[A forgotten realm]** Adding an application without updating `realms` refuses its clients. → The refusal is explicit at login and names the realm in the log; the fix is a config change and restart.
- **[Nodes with different lists]** A rolling config change leaves sync nodes disagreeing for a while. → The entry serves the union and logs the difference; a KV node serves its own list until it restarts.
- **[An old sync node]** One that predates this change sends no `realms`. → Its init counts toward the quorum but adds no realm; an entry whose sync nodes are all old serves only `sys`. Upgrade sync nodes before entries.
