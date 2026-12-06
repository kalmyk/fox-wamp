## Why

A router creates a realm the first time anyone logs into it. On a masterfree cluster that makes a misspelled realm name a silent mistake: `foxctl --realm myap kv list` creates realm `myap` on the KV node and prints an empty table, and a client with a typo in its realm joins an empty realm on the entry and publishes into history nobody reads. A cluster has a known set of application realms, so its config should name them, and nodes should refuse the rest. The simple single-process routers keep creating realms on demand and get no such configuration.

Login failures for a realm are also unhandled today: a realm name that fails validation rejects a promise in the WAMP, MQTT and hyper gates that nothing catches, so the client gets no answer at all.

## What Changes

- The masterfree config gets a required top-level `realms` list of application realm names. A sync node or KV node whose config has no valid list does not start.
- `Router` gets `setAllowedRealms(names)`. Once set, a login to a realm that does not exist yet and is not listed is refused instead of creating it. Only the masterfree node starters call it; the basic routers never do.
- Entry nodes and KV nodes apply the list. The intra-cluster `sys` realm is always allowed. Entry nodes keep having no config file: every sync node sends the list in `INIT_ENTRY_ACCEPTED` (new optional `realms` field), and an entry serves the union of the lists its sync nodes report. Until the first one arrives, an entry serves only `sys`.
- Every gate refuses a realm it cannot open, whatever the reason (not listed, or an invalid name): WAMP sends `ABORT` with `wamp.error.no_such_realm`, MQTT answers `CONNACK` with return code 5 (not authorized), and a hyper `LOGIN` gets an error reply with `wamp.error.no_such_realm`.
- `foxctl` reports the refusal on stderr and exits 1 (`foxctl` task 8.7).

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `distributed-mode`: masterfree nodes serve only the realms the cluster config names.

## Impact

- `lib/router.ts`: `setAllowedRealms()`, refusal in `getRealm()`.
- `lib/realm_error.ts`: `ERROR_NO_SUCH_REALM`.
- `lib/wamp/gate.ts`, `lib/mqtt/gate.ts`, `lib/hyper/gate.ts`: refuse a login whose realm cannot be opened.
- `lib/masterfree/config.ts`: `getRealms()` with validation.
- `lib/masterfree/hyper.h.ts`: `realms` on `BODY_INIT_ENTRY_ACCEPTED`.
- `lib/masterfree/synchronizer.ts`: `StageOneTask` sends the list in `listenEntry`.
- `lib/masterfree/netengine.ts`: `NetEngineMill` applies the reported lists.
- `lib/masterfree/nodes.ts`, `lib/masterfree/kvnode.ts`: sync and KV nodes read the list; entry nodes start with `sys` only.
- `supervisor/config.json`, `supervisor/masterfree.supervisord.ini`, `supervisor/README.md`: example and docs.
